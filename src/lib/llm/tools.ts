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
import { getWikiClient, type PageType } from "../wiki/client";

const MAX_ITERATIONS = 6;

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
        "Substring search across all wiki page bodies. Returns ranked matches with slug, title, type, and a short " +
        "excerpt. Use this when you don't know the exact slug — search by topic keywords, then call wiki_get_page on " +
        "the most relevant hit(s).",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords to search for. Multi-word queries are split by whitespace.",
          },
          limit: {
            type: "number",
            description: "Maximum number of hits to return. Default 10. Range 1-25.",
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
        "List all wiki pages of a given type (slug + title only). Useful when you want to enumerate everything in a " +
        "category (e.g., all entities, all concepts).",
      parameters: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["concept", "entity", "source", "comparison", "playbook"],
          },
        },
        required: ["type"],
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
 *  `record_discovery_answer` and `phase_complete` are added to the model's
 *  tool list and dispatched to these callbacks. */
export interface RecordingContext {
  onRecord: (id: string, value: unknown) => Promise<void>;
  onPhaseComplete: (phase: number) => Promise<void>;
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
        "Signal that all required Discovery items for the current phase are answered. The runtime advances the " +
        "project to the next phase. Call this exactly ONCE, after recording the final required item.",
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
];

export interface RunToolLoopResult {
  finalText: string;
  iterations: number;
  toolCalls: ToolCallObservation[];
}

/**
 * Runs the tool-call loop. Streams ONLY the final assistant message's content
 * via onContent — intermediate tool calls don't surface to the user. Returns
 * the final text once the model produces a response with no further tool calls
 * (or when maxIterations is reached).
 */
export async function runToolLoop(args: RunToolLoopArgs): Promise<RunToolLoopResult> {
  const messages = [...args.messages];
  const maxIters = args.maxIterations ?? MAX_ITERATIONS;
  const temperature = args.temperature ?? 0.2;
  const observed: ToolCallObservation[] = [];
  const tools = args.recording ? [...WIKI_TOOLS, ...RECORDING_TOOLS] : WIKI_TOOLS;

  let finalText = "";
  let iterations = 0;

  for (let i = 0; i < maxIters; i++) {
    iterations = i + 1;

    const stream = await args.client.chat.completions.create({
      model: args.model,
      messages,
      tools,
      tool_choice: "auto",
      stream: true,
      temperature,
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
          const idx = tc.index;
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
      args.onContent(textBuffer);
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
      const result = await dispatchTool(t.name, t.arguments, args.recording);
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
    // Loop continues — model gets another shot with tool results in context.
  }

  if (iterations >= maxIters && finalText === "") {
    // Bail-out: model kept calling tools without producing a final answer.
    finalText = "_[Tool-call loop hit max iterations without a final answer.]_";
    args.onContent(finalText);
  }

  return { finalText, iterations, toolCalls: observed };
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
async function dispatchTool(
  name: string,
  argsJson: string,
  recording?: RecordingContext,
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

    if (name === "wiki_get_page") {
      const slug = String(parsed.slug ?? "");
      const page = await wiki.getPage(slug);
      if (!page) {
        return JSON.stringify({ found: false, slug });
      }
      // Truncate body to keep tool response from blowing context.
      const body = page.body.length > 8000 ? `${page.body.slice(0, 8000)}\n\n…[truncated]` : page.body;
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
      const rawLimit = typeof parsed.limit === "number" ? parsed.limit : 10;
      const limit = Math.max(1, Math.min(25, rawLimit));
      const hits = await wiki.search(query, limit);
      return JSON.stringify({ query, limit, hits });
    }

    if (name === "wiki_list_by_type") {
      const type = String(parsed.type ?? "") as PageType;
      const valid: PageType[] = ["concept", "entity", "source", "comparison", "playbook"];
      if (!valid.includes(type)) {
        return JSON.stringify({ error: `invalid type: ${type}. valid: ${valid.join(", ")}` });
      }
      const pages = await wiki.listByType(type);
      return JSON.stringify({ type, count: pages.length, pages });
    }

    return JSON.stringify({ error: `unknown tool: ${name}` });
  } catch (e) {
    return JSON.stringify({ error: `tool execution failed: ${(e as Error).message}` });
  }
}
