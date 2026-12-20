/**
 * OpenAI tool-call loop with streaming, scoped to wiki access.
 *
 * The advisor exposes the WikiClient as three tools:
 *   - wiki_get_page(slug)
 *   - wiki_search(query, limit?)
 *   - wiki_list_by_type(type)
 *
 * The model can call these to ground its answers in actual wiki content
 * instead of inventing from training data. The loop handles up to N tool
 * iterations, executing each call and feeding results back into the
 * conversation, then streams the model's final natural-language answer to
 * the caller-supplied onContent callback.
 *
 * Tool calls themselves are NOT shown to the user — only the final content
 * stream is. Optional onToolCall hook lets callers log / surface tool usage.
 */

import "server-only";
import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionMessageToolCall,
} from "openai/resources/chat/completions.mjs";
import Anthropic from "@anthropic-ai/sdk";
import { getWikiClient, type PageType } from "../wiki/client";

// Anthropic message shapes. Aliased locally so the Anthropic-native loop below
// stays readable next to the OpenAI-shaped one.
type AnthropicTool = Anthropic.Tool;
type AnthropicMessageParam = Anthropic.MessageParam;
type AnthropicContentBlock = Anthropic.ContentBlockParam;
type AnthropicToolUseBlock = Anthropic.ToolUseBlock;

// Each iteration re-sends the ENTIRE context (system prompt + inlined index +
// all accumulated tool results), so iteration count multiplies input-token cost.
// Tunable so bulk runs (the persona harness) can cap the tail without changing
// interactive chat behaviour.
const MAX_ITERATIONS = Number(process.env.MAX_TOOL_ITERATIONS ?? 20);
// Cumulative cap on tool-result text carried in the conversation. Every
// iteration re-sends ALL prior tool results, so unbounded accumulation is what
// drives requests past the model's context limit (a persona run hit ~457K
// tokens against DeepSeek's 163K ceiling). When the total exceeds this, the
// OLDEST tool results are elided — the model keeps what it just fetched and
// loses only stale context it has already reasoned over.
const TOOL_RESULT_BUDGET = Number(process.env.TOOL_RESULT_BUDGET ?? 120_000);
const ELIDED_NOTE = "[earlier tool result elided to stay within the model's context limit — re-fetch if you still need it]";
/** Most-recent tool results always kept verbatim — the model is reasoning over these right now. */
const KEEP_RECENT_TOOL_RESULTS = Number(process.env.KEEP_RECENT_TOOL_RESULTS ?? 3);

const PAGE_BODY_TRUNCATE = 30_000;
const RAW_BODY_TRUNCATE = 30_000;
const GREP_MAX_HITS = 60;

export const WIKI_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "wiki_get_page",
      description:
        "Fetch the full content of a wiki page by its slug. Use this to ground claims in actual page content " +
        "instead of inventing answers. The slug looks like 'concept-eligibility', 'entity-openg2p-registry-gen2-core', " +
        "'comparison-spar-architecture', etc. Returns the page body + frontmatter, or null if not found.",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "The page slug (kebab-case, with type prefix). E.g., 'concept-eligibility'.",
          },
        },
        required: ["slug"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wiki_search",
      description:
        "Search across all wiki page bodies. Returns ranked matches (slug, title, type, short excerpt) AND `top_page` " +
        "— the FULL body of the #1 hit, inlined so you can answer immediately without a second call. READ `top_page.body` " +
        "before concluding anything: the excerpts are tiny and a fact you need is often in the body, not the excerpt. " +
        "Only conclude 'the wiki doesn't cover this' after reading top_page.body and it genuinely lacks the answer. " +
        "Call wiki_get_page on other hits when you need more than the top page.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords to search for. Multi-word queries are split by whitespace.",
          },
          limit: {
            type: "number",
            description: "Maximum number of hits to return. Default 15. Range 1-40.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wiki_list_by_type",
      description:
        "List all wiki pages of a given type. Returns slug + title + a one-line summary per page (extracted from " +
        "frontmatter or the page's '## Summary' section). This is your primary 'browse what exists' tool — call it " +
        "for one or more types when you need to discover what the wiki covers. Page types: " +
        "'source' = authoritative top-level overviews / READMEs (use for landscape and 'what is OpenG2P / major " +
        "modules' questions); " +
        "'entity' = concrete things (modules, products, services); " +
        "'concept' = abstract topics; " +
        "'comparison' = cross-cutting analyses; " +
        "'playbook' = procedural / phased implementation guides; " +
        "'flow' = directed cross-layer traces (e.g. partner-ingest end-to-end).",
      parameters: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["concept", "entity", "source", "comparison", "playbook", "flow"],
          },
        },
        required: ["type"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wiki_grep",
      description:
        "Regex grep across all markdown/yaml files in BOTH wiki/ (synthesised pages) and raw/ (original Gitbook + " +
        "repo content). Use this when wiki_search excerpts are too narrow or when you suspect the deepest detail " +
        "lives in raw/ rather than the synthesised wiki pages. Returns matching lines with surrounding context. " +
        "Pattern is a JS regex (case-insensitive by default). Optionally narrow scope with pathPrefix " +
        "(e.g. 'raw/gitbook' or 'wiki/concepts').",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "JavaScript regex pattern. Case-insensitive. Examples: 'metadata.driven', 'G2PRegister\\\\b'.",
          },
          pathPrefix: {
            type: "string",
            description:
              "Optional path prefix to narrow the scan (e.g. 'raw/gitbook/products/registry', 'wiki/playbooks'). " +
              "Default: scan both wiki/ and raw/.",
          },
          maxHits: {
            type: "number",
            description: "Cap results. Default 60. Range 1-200.",
          },
          contextLines: {
            type: "number",
            description: "Lines of surrounding context per hit. Default 2. Range 0-5.",
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wiki_read_raw",
      description:
        "Read a file from the raw/ source mirror by relative path. Use this AFTER wiki_grep / wiki_search has " +
        "pointed you at a specific raw file. The raw/ tree contains original Gitbook prose and openg2p repo " +
        "READMEs/configs — typically more detail than synthesised wiki/ pages, but unstructured. " +
        "Path is relative to raw/ (e.g. 'gitbook/products/registry/registry/use-case-implementation.md') or " +
        "may include the leading 'raw/'. Returns null if not found.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Relative path under raw/. E.g. 'gitbook/products/registry/registry/use-case-implementation.md' " +
              "or 'raw/repos/openg2p-registry/README.md'.",
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
];

interface AccumulatedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolCallObservation {
  name: string;
  arguments: unknown;
  resultPreview: string;
}

/** Side-effect callbacks for the project-mutation tools. When provided,
 *  `record_discovery_answer`, `phase_complete`, and `save_phase_report`
 *  are added to the model's tool list and dispatched to these callbacks. */
export interface RecordingContext {
  onRecord: (id: string, value: unknown) => Promise<void>;
  onPhaseComplete: (phase: number) => Promise<void>;
  /** Persist an APPROVED phase report. Must only be called after the user
   *  has explicitly signed off — the prompt enforces this discipline. */
  onSavePhaseReport: (
    phase: number,
    content: string,
  ) => Promise<{ version: number; path: string }>;
}

/** Side-effect callback for the Chat-mode `flag_wiki_gap` tool. When provided,
 *  the tool is added to the model's tool list and dispatched to onFlagGap. */
export interface GapWriterContext {
  onFlagGap: (gap: {
    topic: string;
    user_question: string;
    what_wiki_says: string;
    what_would_help: string;
  }) => Promise<void>;
}

export interface RunToolLoopArgs {
  client: OpenAI;
  model: string;
  messages: ChatCompletionMessageParam[];
  /** Per-token content callback. Called only for the final response, not for
   *  intermediate tool-call iterations. */
  onContent: (delta: string) => void;
  /** Optional hook fired each time the model invokes a tool (for logging/UI). */
  onToolCall?: (obs: ToolCallObservation) => void;
  /** Optional cap on iterations. Defaults to MAX_ITERATIONS. */
  maxIterations?: number;
  /** OpenAI temperature. Defaults to 0.2. */
  temperature?: number;
  /** When provided, exposes record_discovery_answer + phase_complete as tools
   *  the model can call instead of emitting fenced text tags. */
  recording?: RecordingContext;
  /** When provided, exposes flag_wiki_gap as a tool. Chat mode uses this; the
   *  prompt instructs the model to ASK the user before calling. */
  gapWriter?: GapWriterContext;
  /** Native Anthropic client. When present, the Anthropic-native loop runs
   *  instead of the OpenAI-shaped one, enabling prompt caching. Callers just
   *  pass `llm.anthropic` through; it is undefined for every other provider. */
  anthropic?: Anthropic;
  /** When true, forces the model to invoke a tool on the FIRST iteration of
   *  this turn (`tool_choice: "required"`). Subsequent iterations revert to
   *  `"auto"` so the model can produce its final answer. Used by Chat mode
   *  to guarantee retrieval before the model is allowed to reply — without
   *  this, smaller models (Haiku, Gemini Flash) often skip tool use entirely
   *  even when the prompt mandates searching first. */
  forceToolOnFirstIteration?: boolean;
}

const RECORDING_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "record_discovery_answer",
      description:
        "Persist a Discovery item's answer into the project's working_case. Call this EVERY time the implementer " +
        "answers a Discovery item (or volunteers a fact that maps to one). The runtime writes it to the database " +
        "and updates the working_case panel in real time. There is NO other way to record an answer — saying 'I've " +
        "noted that' in prose without calling this tool does NOTHING.",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "The exact Discovery item id from the playbook (e.g., 'country', 'implementing_organisation').",
          },
          value: {
            description:
              "The answer, JSON-typed to match the item's Type: string for text/prose; number for number; boolean " +
              "for boolean; array for list; object for classification.",
          },
        },
        required: ["id", "value"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "phase_complete",
      description:
        "Signal that the current phase is complete and the project should advance to the next phase. " +
        "Call this ONLY AFTER (a) the implementer has explicitly approved the phase report, AND " +
        "(b) you have called save_phase_report with the approved content. Calling phase_complete " +
        "before sign-off advances the project incorrectly.",
      parameters: {
        type: "object",
        properties: {
          phase: {
            type: "number",
            description: "The phase number that just completed (e.g., 1).",
          },
        },
        required: ["phase"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_phase_report",
      description:
        "Persist an APPROVED phase report to disk. Call this EXACTLY ONCE per phase, IMMEDIATELY AFTER " +
        "the implementer explicitly approves the report (e.g. says 'approve', 'sign off', 'looks good, " +
        "proceed') AND BEFORE phase_complete. Never call for drafts or proposed versions — only the " +
        "version the user signed off on. The runtime auto-versions and writes to a project-scoped " +
        "directory; the file is plain markdown for later review.",
      parameters: {
        type: "object",
        properties: {
          phase: {
            type: "number",
            description: "The phase number being signed off (e.g., 1 for the Requirements Analysis Report).",
          },
          content: {
            type: "string",
            description:
              "The full markdown body of the approved report — exactly the version the user said 'approve' to. " +
              "Include all sections per the playbook's Output spec. Do NOT include the title/heading or " +
              "approved-by metadata; the runtime adds those.",
          },
        },
        required: ["phase", "content"],
        additionalProperties: false,
      },
    },
  },
];

const GAP_WRITER_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "flag_wiki_gap",
      description:
        "Record a content gap — a topic the user asked about that the wiki doesn't currently cover. " +
        "Only call this AFTER the user has explicitly confirmed they want it flagged ('yes, please flag it'). " +
        "Never call without that confirmation. The tool appends a structured entry to a markdown file the " +
        "documentation maintainers review.",
      parameters: {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description:
              "Short topic name in title-case noun phrase form (e.g., 'Fayda national ID integration', " +
              "'ODK form templates for standard registries'). Used as the gap's identifier.",
          },
          user_question: {
            type: "string",
            description: "The user's verbatim or near-verbatim question that surfaced the gap.",
          },
          what_wiki_says: {
            type: "string",
            description:
              "What the wiki DOES cover on this topic, in one sentence. Be specific about which page(s) " +
              "you checked, e.g. 'Generic OIDC pattern via eSignet on [[concept-identity-resolution]]; no " +
              "Fayda-specific guidance.' If literally nothing was found, say 'no relevant page found'.",
          },
          what_would_help: {
            type: "string",
            description:
              "One sentence describing what specific content would close the gap, e.g. 'Country-specific " +
              "MOSIP/Fayda integration guide with concrete config examples.'",
          },
        },
        required: ["topic", "user_question", "what_wiki_says", "what_would_help"],
        additionalProperties: false,
      },
    },
  },
];

export interface RunToolLoopResult {
  finalText: string;
  iterations: number;
  toolCalls: ToolCallObservation[];
  /** Real token usage, Anthropic path only. `cacheRead` vs `cacheWrite` is how
   *  you verify prompt caching is actually working: after the first call the
   *  reads should dominate, billed at ~0.1x. */
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Total characters of message payload sent across all iterations.
   *  Because every iteration re-sends the whole conversation, this is the real
   *  driver of input-token cost — measured directly rather than estimated from
   *  the provider, so it works identically on any backend. ~4 chars/token. */
  approxInputChars: number;
}

/**
 * Runs the tool-call loop. Streams ONLY the final assistant message's content
 * via onContent — intermediate tool calls don't surface to the user. Returns
 * the final text once the model produces a response with no further tool calls
 * (or when maxIterations is reached).
 */

/**
 * Keep accumulated tool output inside TOOL_RESULT_BUDGET by eliding the oldest
 * tool messages first. Mutates in place; returns how many were elided.
 *
 * We elide rather than delete because the OpenAI wire format requires every
 * assistant tool_call to keep a matching tool message — dropping one would
 * desync the conversation and error.
 */
function enforceToolResultBudget(messages: ChatCompletionMessageParam[]): number {
  let total = 0;
  const toolIdx: number[] = [];
  messages.forEach((m, i) => {
    if (m.role === "tool" && typeof m.content === "string") {
      total += m.content.length;
      toolIdx.push(i);
    }
  });
  if (total <= TOOL_RESULT_BUDGET) return 0;

  // Never elide what the model just fetched — that would blank the very content
  // it is about to reason over. Only older results are eligible.
  const eligible = toolIdx.slice(0, Math.max(0, toolIdx.length - KEEP_RECENT_TOOL_RESULTS));

  let elided = 0;
  for (const i of eligible) {
    if (total <= TOOL_RESULT_BUDGET) break;
    const m = messages[i] as { role: "tool"; content: string };
    if (m.content === ELIDED_NOTE) continue;
    total -= m.content.length - ELIDED_NOTE.length;
    m.content = ELIDED_NOTE;
    elided++;
  }
  return elided;
}

/** The tool set for a turn: wiki tools, plus the optional recording / gap-writer
 *  tools. Shared so both the OpenAI and Anthropic loops expose the same surface. */
function buildToolList(
  recording?: RecordingContext,
  gapWriter?: GapWriterContext,
): ChatCompletionTool[] {
  const tools: ChatCompletionTool[] = [...WIKI_TOOLS];
  if (recording) tools.push(...RECORDING_TOOLS);
  if (gapWriter) tools.push(...GAP_WRITER_TOOLS);
  return tools;
}

export async function runToolLoop(args: RunToolLoopArgs): Promise<RunToolLoopResult> {
  // Anthropic gets the native path (prompt caching); everyone else the
  // OpenAI-shaped one. Same inputs, same result shape, so callers don't branch.
  if (args.anthropic) {
    return runToolLoopAnthropic({ ...args, anthropic: args.anthropic });
  }

  const messages = [...args.messages];
  const maxIters = args.maxIterations ?? MAX_ITERATIONS;
  const temperature = args.temperature ?? 0.2;
  const observed: ToolCallObservation[] = [];
  const tools = buildToolList(args.recording, args.gapWriter);

  let finalText = "";
  let iterations = 0;
  let approxInputChars = 0;

  for (let i = 0; i < maxIters; i++) {
    iterations = i + 1;

    // First iteration: optionally force a tool call so the model can't skip
    // retrieval. Subsequent iterations revert to auto so the model can write
    // its final answer.
    const toolChoice =
      i === 0 && args.forceToolOnFirstIteration ? "required" : "auto";

    const { temperatureParam } = await import("../llm");
    // Measure what we're about to send. Every iteration re-ships the whole
    // conversation, so this accumulates the true input-token driver.
    for (const m of messages) {
      const c = (m as { content?: unknown }).content;
      approxInputChars += typeof c === "string" ? c.length : c ? JSON.stringify(c).length : 0;
    }

    const stream = await args.client.chat.completions.create({
      model: args.model,
      messages,
      tools,
      tool_choice: toolChoice,
      stream: true,
      ...temperatureParam(args.model, temperature),
    });

    let textBuffer = "";
    const toolAccum: AccumulatedToolCall[] = [];

    for await (const part of stream) {
      const delta = part.choices[0]?.delta;
      if (!delta) continue;

      if (delta.content) {
        textBuffer += delta.content;
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          // OpenAI's spec includes `index` on every tool_call delta so partial
          // chunks can be assembled. Gemini's OpenAI-compat layer omits it
          // (it ships the whole tool call in one chunk instead of streaming
          // it across deltas). When `index` is missing, prefer to dedupe by
          // tc.id; fall back to the next available slot.
          let idx: number;
          if (typeof tc.index === "number") {
            idx = tc.index;
          } else if (tc.id) {
            const existing = toolAccum.findIndex((t) => t?.id === tc.id);
            idx = existing >= 0 ? existing : toolAccum.length;
          } else {
            idx = toolAccum.length;
          }
          if (toolAccum[idx] === undefined) {
            toolAccum[idx] = { id: "", name: "", arguments: "" };
          }
          const slot = toolAccum[idx];
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name = tc.function.name;
          if (tc.function?.arguments) slot.arguments += tc.function.arguments;
        }
      }
    }

    if (toolAccum.length === 0) {
      // No tool calls — this is the final response. Stream its content out
      // (we held it back during this iteration to avoid duplicating partials
      // when an iteration also has tool calls).
      finalText = textBuffer;
      if (!textBuffer) {
        // Empty content AND no tool calls = the provider returned a vacuous
        // completion. Most common causes: content filter, safety refusal,
        // an empty stream from the provider, or rate-limit cut mid-response.
        // Surface something so the user doesn't see a blank bubble.
        console.warn(
          `[runToolLoop] iteration ${iterations}: empty content and no tool_calls. ` +
            `Provider may have refused or returned an empty completion. ` +
            `model=${args.model} prior_iterations=${iterations}`,
        );
        finalText =
          "_The model returned an empty response. This often means a safety filter, " +
          "rate-limit truncation, or a provider hiccup. Try rephrasing the question, " +
          "or check the server console for [llm] / [chat] log lines._";
        args.onContent(finalText);
      } else {
        args.onContent(textBuffer);
      }
      break;
    }

    // Model wants to call tools. Append the assistant's tool_calls message
    // (any narration in textBuffer comes along, with content set to it or null).
    messages.push({
      role: "assistant",
      content: textBuffer || null,
      tool_calls: toolAccum.map<ChatCompletionMessageToolCall>((t) => ({
        id: t.id,
        type: "function",
        function: { name: t.name, arguments: t.arguments },
      })),
    });

    // Execute each tool and append its result as a tool message.
    for (const t of toolAccum) {
      const result = await dispatchTool(t.name, t.arguments, args.recording, args.gapWriter);
      const preview = result.length > 200 ? `${result.slice(0, 200)}…` : result;
      const obs: ToolCallObservation = {
        name: t.name,
        arguments: safeParse(t.arguments),
        resultPreview: preview,
      };
      observed.push(obs);
      args.onToolCall?.(obs);
      messages.push({
        role: "tool",
        tool_call_id: t.id,
        content: result,
      });
    }

    // Bound what we carry forward, so the NEXT iteration's request can't blow
    // past the context limit purely from accumulated retrieval.
    const elided = enforceToolResultBudget(messages);
    if (elided > 0) {
      console.warn(`[runToolLoop] tool-result budget exceeded; elided ${elided} older result(s).`);
    }
    // Loop continues — model gets another shot with tool results in context.
  }

  if (iterations >= maxIters && finalText === "") {
    // Bail-out: model kept calling tools without producing a final answer.
    finalText = "_[Tool-call loop hit max iterations without a final answer.]_";
    args.onContent(finalText);
  }

  return { finalText, iterations, toolCalls: observed, approxInputChars };
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}

/**
 * Dispatch a tool call to the WikiClient. Returns the result as a JSON string
 * (which is what OpenAI expects in the tool message content).
 */
/**
 * Execute one wiki tool by name. Exported so the MCP server
 * (scripts/mcp-server.ts) serves exactly the same tool behaviour as chat —
 * same search, same top_page auto-fetch, same truncation.
 */
export async function dispatchTool(
  name: string,
  argsJson: string,
  recording?: RecordingContext,
  gapWriter?: GapWriterContext,
): Promise<string> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(argsJson);
  } catch (e) {
    return JSON.stringify({ error: `failed to parse tool arguments: ${(e as Error).message}` });
  }

  const wiki = getWikiClient();

  try {
    if (name === "record_discovery_answer") {
      if (!recording) {
        return JSON.stringify({ error: "recording is not enabled in this context" });
      }
      const id = String(parsed.id ?? "");
      if (!id) return JSON.stringify({ error: "id is required" });
      await recording.onRecord(id, parsed.value);
      return JSON.stringify({ ok: true, recorded: { id, value: parsed.value } });
    }

    if (name === "phase_complete") {
      if (!recording) {
        return JSON.stringify({ error: "recording is not enabled in this context" });
      }
      const phase = typeof parsed.phase === "number" ? parsed.phase : Number(parsed.phase);
      if (!Number.isFinite(phase)) {
        return JSON.stringify({ error: "phase must be a number" });
      }
      await recording.onPhaseComplete(phase);
      return JSON.stringify({ ok: true, phaseCompleted: phase });
    }

    if (name === "save_phase_report") {
      if (!recording) {
        return JSON.stringify({ error: "save_phase_report is not enabled in this context" });
      }
      const phase = typeof parsed.phase === "number" ? parsed.phase : Number(parsed.phase);
      if (!Number.isFinite(phase)) {
        return JSON.stringify({ error: "phase must be a number" });
      }
      const content = typeof parsed.content === "string" ? parsed.content : "";
      if (!content.trim()) {
        return JSON.stringify({ error: "content is required and must be non-empty" });
      }
      const result = await recording.onSavePhaseReport(phase, content);
      return JSON.stringify({ ok: true, savedVersion: result.version, path: result.path });
    }

    if (name === "flag_wiki_gap") {
      if (!gapWriter) {
        return JSON.stringify({ error: "flag_wiki_gap is not enabled in this context" });
      }
      const topic = String(parsed.topic ?? "").trim();
      const user_question = String(parsed.user_question ?? "").trim();
      const what_wiki_says = String(parsed.what_wiki_says ?? "").trim();
      const what_would_help = String(parsed.what_would_help ?? "").trim();
      if (!topic || !user_question || !what_wiki_says || !what_would_help) {
        return JSON.stringify({
          error:
            "all of topic, user_question, what_wiki_says, what_would_help are required and must be non-empty",
        });
      }
      await gapWriter.onFlagGap({ topic, user_question, what_wiki_says, what_would_help });
      return JSON.stringify({ ok: true, flagged: { topic } });
    }

    if (name === "wiki_get_page") {
      const slug = String(parsed.slug ?? "");
      const page = await wiki.getPage(slug);
      if (!page) {
        return JSON.stringify({ found: false, slug });
      }
      // Truncate body to keep tool response from blowing context.
      const body =
        page.body.length > PAGE_BODY_TRUNCATE
          ? `${page.body.slice(0, PAGE_BODY_TRUNCATE)}\n\n…[truncated]`
          : page.body;
      return JSON.stringify({
        found: true,
        slug: page.slug,
        type: page.type,
        title: page.title,
        body,
        meta: page.meta,
      });
    }

    if (name === "wiki_search") {
      const query = String(parsed.query ?? "");
      const rawLimit = typeof parsed.limit === "number" ? parsed.limit : 15;
      const limit = Math.max(1, Math.min(40, rawLimit));
      const hits = await wiki.search(query, limit);
      // Auto-fetch the top-ranked page's body and inline it. Small models often
      // skip wiki_get_page and answer from the 200-char excerpt alone — wrongly
      // concluding "the wiki doesn't cover this" even when the answer sits in
      // the #1 hit's body (the IIITB "where is OpenG2P based" case). Inlining the
      // top page removes the dependence on the model choosing to open it. Capped
      // to bound token cost; the model still opens others via wiki_get_page.
      let top_page: { slug: string; title: string; body: string } | undefined;
      if (hits.length > 0) {
        const page = await wiki.getPage(hits[0].slug);
        if (page) {
          const CAP = 4000;
          const body = page.body.length > CAP ? `${page.body.slice(0, CAP)}\n…[truncated — wiki_get_page for full body]` : page.body;
          top_page = { slug: page.slug, title: page.title, body };
        }
      }
      return JSON.stringify({ query, limit, hits, top_page });
    }

    if (name === "wiki_list_by_type") {
      const type = String(parsed.type ?? "") as PageType;
      const valid: PageType[] = ["concept", "entity", "source", "comparison", "playbook", "flow"];
      if (!valid.includes(type)) {
        return JSON.stringify({ error: `invalid type: ${type}. valid: ${valid.join(", ")}` });
      }
      const pages = await wiki.listByType(type);
      return JSON.stringify({ type, count: pages.length, pages });
    }

    if (name === "wiki_grep") {
      const pattern = String(parsed.pattern ?? "");
      if (!pattern) return JSON.stringify({ error: "pattern is required" });
      const pathPrefix =
        typeof parsed.pathPrefix === "string" ? parsed.pathPrefix : undefined;
      const maxHits =
        typeof parsed.maxHits === "number" ? parsed.maxHits : GREP_MAX_HITS;
      const contextLines =
        typeof parsed.contextLines === "number" ? parsed.contextLines : 2;
      const hits = await wiki.grep(pattern, { pathPrefix, maxHits, contextLines });
      return JSON.stringify({ pattern, pathPrefix, count: hits.length, hits });
    }

    if (name === "wiki_read_raw") {
      const path = String(parsed.path ?? "");
      if (!path) return JSON.stringify({ error: "path is required" });
      const file = await wiki.readRaw(path);
      if (!file) return JSON.stringify({ found: false, path });
      const body =
        file.body.length > RAW_BODY_TRUNCATE
          ? `${file.body.slice(0, RAW_BODY_TRUNCATE)}\n\n…[truncated]`
          : file.body;
      return JSON.stringify({ found: true, path: file.path, body });
    }

    return JSON.stringify({ error: `unknown tool: ${name}` });
  } catch (e) {
    return JSON.stringify({ error: `tool execution failed: ${(e as Error).message}` });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Anthropic-native tool loop (prompt caching)
// ═══════════════════════════════════════════════════════════════════════════
//
// Why this exists alongside the OpenAI-shaped loop above: `cache_control` is an
// Anthropic-native parameter and is not plumbed through the OpenAI-compatible
// endpoint. Without it every request re-pays full price for a prefix that never
// changes — measured at ~22K tokens of inlined wiki index, re-sent on every one
// of ~4 iterations per question (~60% of input spend).
//
// Caching is a PREFIX match over `tools → system → messages`. Our tools and
// system prompt are byte-identical across every iteration AND every question in
// a run, and only the question varies — close to the ideal case. A cache read
// costs ~0.1x, and the prefix stays warm for the 5-minute default TTL, which a
// back-to-back persona run comfortably stays inside.
//
// Crucially this changes only BILLING, not what the model sees: a cache hit
// reconstructs a byte-identical prefix, so output quality is unaffected.

/** OpenAI tool defs → Anthropic tool defs (`parameters` → `input_schema`). */
function toAnthropicTools(tools: ChatCompletionTool[]): AnthropicTool[] {
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description ?? "",
    input_schema: (t.function.parameters ?? { type: "object", properties: {} }) as AnthropicTool["input_schema"],
  }));
}

/**
 * Split the OpenAI-shaped message list into Anthropic's (system, messages).
 * Anthropic carries the system prompt as a top-level parameter rather than a
 * message, which is also what lets us mark it cacheable.
 */
function splitSystem(messages: ChatCompletionMessageParam[]): {
  system: string;
  rest: ChatCompletionMessageParam[];
} {
  const sys: string[] = [];
  const rest: ChatCompletionMessageParam[] = [];
  for (const m of messages) {
    if (m.role === "system" && typeof m.content === "string") sys.push(m.content);
    else rest.push(m);
  }
  return { system: sys.join("\n\n"), rest };
}

/** Same budget rule as the OpenAI path, applied to Anthropic tool_result blocks. */
function enforceAnthropicBudget(messages: AnthropicMessageParam[]): number {
  const blocks: { text: string; set: (v: string) => void }[] = [];
  let total = 0;
  for (const m of messages) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    for (const b of m.content as AnthropicContentBlock[]) {
      if (b.type === "tool_result" && typeof b.content === "string") {
        const blk = b as { content: string };
        total += blk.content.length;
        blocks.push({ text: blk.content, set: (v) => (blk.content = v) });
      }
    }
  }
  if (total <= TOOL_RESULT_BUDGET) return 0;
  const eligible = blocks.slice(0, Math.max(0, blocks.length - KEEP_RECENT_TOOL_RESULTS));
  let elided = 0;
  for (const b of eligible) {
    if (total <= TOOL_RESULT_BUDGET) break;
    if (b.text === ELIDED_NOTE) continue;
    total -= b.text.length - ELIDED_NOTE.length;
    b.set(ELIDED_NOTE);
    elided++;
  }
  return elided;
}

export async function runToolLoopAnthropic(
  args: RunToolLoopArgs & { anthropic: Anthropic },
): Promise<RunToolLoopResult> {
  const maxIters = args.maxIterations ?? MAX_ITERATIONS;
  const { system, rest } = splitSystem(args.messages);
  const tools = toAnthropicTools(buildToolList(args.recording, args.gapWriter));

  const messages: AnthropicMessageParam[] = rest.map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
  }));

  const observed: ToolCallObservation[] = [];
  let finalText = "";
  let iterations = 0;
  let approxInputChars = 0;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  for (let i = 0; i < maxIters; i++) {
    iterations++;
    approxInputChars +=
      system.length + messages.reduce((a, m) => a + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content).length), 0);

    const stream = args.anthropic.messages.stream({
      model: args.model,
      max_tokens: 8192,
      temperature: args.temperature ?? 0.2,
      // cache_control on the LAST system block caches the whole tools+system
      // prefix. This is the single highest-value line in this file.
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      tools,
      // Force retrieval on the first iteration, same intent as the OpenAI path.
      ...(args.forceToolOnFirstIteration && i === 0 ? { tool_choice: { type: "any" as const } } : {}),
      messages,
    });

    // Only stream text to the caller once the model is actually answering; text
    // emitted alongside tool calls is intermediate narration.
    let sawToolUse = false;
    let pending = "";
    stream.on("text", (t: string) => {
      pending += t;
      if (!sawToolUse) args.onContent(t);
    });

    const msg = await stream.finalMessage();
    usage.input += msg.usage.input_tokens ?? 0;
    usage.output += msg.usage.output_tokens ?? 0;
    usage.cacheRead += msg.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += msg.usage.cache_creation_input_tokens ?? 0;
    const toolUses = msg.content.filter((b): b is AnthropicToolUseBlock => b.type === "tool_use");

    if (toolUses.length === 0) {
      finalText = msg.content
        .filter((b) => b.type === "text")
        .map((b) => (b as Anthropic.TextBlock).text)
        .join("");
      if (!finalText) finalText = pending;
      return { finalText, iterations, toolCalls: observed, approxInputChars, usage };
    }

    sawToolUse = true;
    messages.push({ role: "assistant", content: msg.content as AnthropicContentBlock[] });

    const results: AnthropicContentBlock[] = [];
    for (const tu of toolUses) {
      const result = await dispatchTool(tu.name, JSON.stringify(tu.input), args.recording, args.gapWriter);
      const preview = result.length > 200 ? `${result.slice(0, 200)}…` : result;
      const obs: ToolCallObservation = { name: tu.name, arguments: tu.input, resultPreview: preview };
      observed.push(obs);
      args.onToolCall?.(obs);
      results.push({ type: "tool_result", tool_use_id: tu.id, content: result } as AnthropicContentBlock);
    }
    messages.push({ role: "user", content: results });

    const elided = enforceAnthropicBudget(messages);
    if (elided > 0) console.warn(`[runToolLoopAnthropic] tool-result budget exceeded; elided ${elided} older result(s).`);
  }

  console.warn(`[runToolLoopAnthropic] hit maxIterations=${maxIters} without a final answer.`);
  return { finalText, iterations, toolCalls: observed, approxInputChars, usage };
}
