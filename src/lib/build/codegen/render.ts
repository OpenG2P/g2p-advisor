/**
 * LLM-driven file renderer for Phase 2 codegen.
 *
 * The model returns its output by **calling a single tool** named
 * `submit_files`. Tool calling is supported uniformly across every provider
 * the build-mode LLM may target (Anthropic, OpenAI, Gemini, Groq via
 * OpenAI-compat); using `response_format: { type: "json_schema" }` runs into
 * provider-specific strictness rules (Anthropic in particular requires
 * `strict: true` AND every property in `required` AND `additionalProperties:
 * false` on every nested object — and changes its requirements as the API
 * evolves). Tool calls have a stable, well-understood schema and never
 * involve the model emitting raw JSON we then have to parse from prose.
 *
 * The orchestrator never trusts the model with absolute paths; the caller
 * supplies a `targetRoot` and we join + sandbox-check every path before
 * writing. Anything outside `targetRoot` is rejected.
 */

import "server-only";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { getLLM, temperatureParam } from "../../llm";
import { appendEvent } from "../../services/buildJobs";

export interface RenderedFile {
  path: string;
  content: string;
}

export interface RenderFilesArgs {
  jobId: string;
  step: string;
  targetRoot: string;
  systemPrompt: string;
  userPrompt: string;
  /**
   * Cap for output tokens. Sonnet caps at 64K; reasonable per-batch is 8–16K
   * to keep response time predictable. The caller batches large file sets.
   */
  maxOutputTokens?: number;
  temperature?: number;
}

export interface RenderFilesResult {
  files: RenderedFile[];
  rawResponseLength: number;
  modelUsed: string;
}

class CodegenError extends Error {}

/**
 * Decide whether a codegen-call error is worth retrying. Transient
 * server-side issues (5xx, 429 rate limits, connection resets, our own
 * stall-timer abort) get retried; client-side issues (auth, schema
 * validation, abort by user, malformed tool-call output) do not.
 *
 * Declared BEFORE renderFiles (rather than relying on hoisting at the
 * bottom of the file) — Next.js + webpack-internal bundling has been seen
 * to break function-declaration hoisting across `for await` boundaries,
 * even though tsc is happy with it.
 */
const isRetryable = (e: unknown): boolean => {
  if (!e || typeof e !== "object") return false;
  const err = e as { status?: number; message?: string; name?: string };
  if (typeof err.status === "number") {
    if (err.status === 429) return true;
    if (err.status >= 500 && err.status < 600) return true;
    return false;
  }
  const msg = (err.message ?? "").toLowerCase();
  if (msg.includes("internal server error")) return true;
  if (msg.includes("overloaded")) return true;
  if (msg.includes("rate limit") || msg.includes("rate_limit")) return true;
  if (msg.includes("econnreset") || msg.includes("etimedout")) return true;
  if (msg.includes("stream stalled")) return true;
  if (msg.includes("total time exceeded")) return false; // we already gave up
  return false;
};

/**
 * Run one LLM call, parse the JSON, write the files, and return what was
 * written (for logging). Throws CodegenError if the model returned malformed
 * output or any path escaped `targetRoot`.
 */
export async function renderFiles(args: RenderFilesArgs): Promise<RenderFilesResult> {
  const llm = getLLM("build");

  const submitFilesTool = {
    type: "function" as const,
    function: {
      name: "submit_files",
      description:
        "Submit every file the codegen task should produce. Call this exactly once with the complete file set; do not return prose alongside.",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            description: "Every file to write, with its relative path and full body.",
            items: {
              type: "object",
              properties: {
                path: {
                  type: "string",
                  description:
                    "Path relative to the codegen target root. No leading slash, no '..' segments.",
                },
                content: {
                  type: "string",
                  description: "Complete file contents, including a trailing newline.",
                },
              },
              required: ["path", "content"],
            },
          },
        },
        required: ["files"],
      },
    },
  };

  // Stream the tool-call response so:
  //   (a) the panel shows token-by-token progress instead of a 1–2 minute
  //       black box;
  //   (b) we can detect a stalled stream (no tokens for STALL_MS) and abort;
  //   (c) the overall request has a hard ceiling (TOTAL_TIMEOUT_MS).
  // Plus retry-with-backoff for transient API 5xx and rate-limit hiccups —
  // these are common during peak hours and shouldn't fail a 5-15-minute
  // build. Non-retryable errors (auth, schema) bail out immediately.
  const STALL_MS = 60_000;
  const TOTAL_TIMEOUT_MS = 5 * 60_000;
  const PROGRESS_LOG_INTERVAL_MS = 5_000;
  const MAX_ATTEMPTS = 3;
  const BACKOFF_MS = [10_000, 30_000];

  let rawArgs = "";
  let toolCallName: string | null = null;
  let textContent = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    rawArgs = "";
    toolCallName = null;
    textContent = "";
    let lastProgressLog = Date.now();
    let chunkCount = 0;

    const abort = new AbortController();
    const totalTimer = setTimeout(() => {
      abort.abort(new Error(`Codegen total time exceeded ${TOTAL_TIMEOUT_MS}ms`));
    }, TOTAL_TIMEOUT_MS);
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        abort.abort(new Error(`Codegen stream stalled (no tokens for ${STALL_MS}ms)`));
      }, STALL_MS);
    };

    try {
      const stream = await llm.client.chat.completions.create(
        {
          model: llm.model,
          ...temperatureParam(llm.model, args.temperature ?? 0.1),
          max_tokens: args.maxOutputTokens ?? 16_000,
          tools: [submitFilesTool],
          tool_choice: { type: "function", function: { name: "submit_files" } },
          stream: true,
          messages: [
            { role: "system", content: args.systemPrompt },
            { role: "user", content: args.userPrompt },
          ],
        },
        { signal: abort.signal },
      );

      resetStallTimer();
      for await (const chunk of stream) {
        chunkCount += 1;
        resetStallTimer();
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;
        if (typeof delta.content === "string") textContent += delta.content;
        const tc = delta.tool_calls?.[0];
        if (tc) {
          if (tc.function?.name) toolCallName = tc.function.name;
          if (tc.function?.arguments) rawArgs += tc.function.arguments;
        }
        const now = Date.now();
        if (now - lastProgressLog >= PROGRESS_LOG_INTERVAL_MS) {
          await appendEvent({
            jobId: args.jobId,
            kind: "log",
            step: args.step,
            message: `Codegen streaming… ${rawArgs.length} chars of tool args received (${chunkCount} chunks).`,
          });
          lastProgressLog = now;
        }
      }
      clearTimeout(totalTimer);
      if (stallTimer) clearTimeout(stallTimer);
      break; // success — leave retry loop
    } catch (e) {
      clearTimeout(totalTimer);
      if (stallTimer) clearTimeout(stallTimer);
      const message = (e as Error).message;
      const retryable = isRetryable(e);
      if (retryable && attempt < MAX_ATTEMPTS) {
        const wait = BACKOFF_MS[attempt - 1];
        await appendEvent({
          jobId: args.jobId,
          kind: "log",
          step: args.step,
          message: `Codegen attempt ${attempt}/${MAX_ATTEMPTS} hit a retryable error — ${message}. Retrying in ${wait / 1000}s…`,
        });
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      throw new CodegenError(
        `Codegen LLM call failed after ${attempt} attempt(s) (model=${llm.model}): ${message}. ` +
          `Received ${rawArgs.length} chars of tool args + ${textContent.length} chars of prose before failure.`,
      );
    }
  }

  if (toolCallName !== "submit_files" || !rawArgs) {
    throw new CodegenError(
      `Codegen LLM did not call submit_files (model=${llm.model}). ` +
        `Tool name: ${toolCallName ?? "<none>"}, args length: ${rawArgs.length}, ` +
        `prose: ${textContent.slice(0, 200)}`,
    );
  }

  let parsed: { files?: Array<{ path?: string; content?: string }> };
  try {
    parsed = JSON.parse(rawArgs) as typeof parsed;
  } catch (e) {
    throw new CodegenError(
      `Codegen LLM submit_files arguments were not valid JSON (model=${llm.model}, ${rawArgs.length} chars). ` +
        `Parse error: ${(e as Error).message}. Snippet: ${rawArgs.slice(0, 200)}`,
    );
  }

  if (!parsed.files || !Array.isArray(parsed.files) || parsed.files.length === 0) {
    throw new CodegenError(
      `Codegen LLM submit_files did not include a non-empty "files" array. Got keys: ${Object.keys(parsed).join(", ") || "<none>"}.`,
    );
  }

  const safeRoot = resolve(args.targetRoot);
  const written: RenderedFile[] = [];
  for (const f of parsed.files) {
    if (typeof f.path !== "string" || typeof f.content !== "string") {
      throw new CodegenError(`Codegen LLM emitted a file entry missing path or content: ${JSON.stringify(f)}`);
    }
    const cleanRel = normalize(f.path).replace(/^[/\\]+/, "");
    const fullPath = resolve(join(safeRoot, cleanRel));
    if (!fullPath.startsWith(safeRoot + sep) && fullPath !== safeRoot) {
      throw new CodegenError(`Codegen LLM tried to write outside target root: ${f.path}`);
    }
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, f.content, "utf8");
    written.push({ path: cleanRel, content: f.content });
  }

  await appendEvent({
    jobId: args.jobId,
    kind: "log",
    step: args.step,
    message: `Wrote ${written.length} generated file(s) (${rawArgs.length} chars of tool args from ${llm.model}).`,
    data: { files: written.map((w) => w.path) },
  });

  return { files: written, rawResponseLength: rawArgs.length, modelUsed: llm.model };
}
