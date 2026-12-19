/**
 * Multi-provider LLM client factory.
 *
 * All providers reached through the OpenAI SDK — Groq, Gemini, and Anthropic
 * all expose OpenAI-compatible endpoints, so we just override baseURL:
 *   - "openai"     → api.openai.com,                                  default model: OPENAI_MODEL    or gpt-4o-mini
 *   - "groq"       → api.groq.com/openai/v1,                          default model: GROQ_MODEL      or llama-3.3-70b-versatile
 *   - "gemini"     → generativelanguage.googleapis.com/v1beta/openai, default model: GEMINI_MODEL    or gemini-2.5-flash
 *   - "anthropic"  → api.anthropic.com/v1,                            default model: ADVISOR_ANTHROPIC_MODEL or claude-sonnet-4-6
 *
 * Per-mode selection. Chat-mode, Project-mode (Phase 1 Discovery), and
 * Build-mode (Phase 2 codegen) can each run a different provider/model. Phase 1
 * is mostly Q&A + wiki retrieval and works fine on cheap/fast models like
 * Haiku or Gemini Flash. Phase 2 produces real code (model edits, Docker
 * configs, Helm overrides, generated tests) so we recommend a stronger model
 * — Sonnet by default — even when the rest of the app runs on Haiku.
 *
 *   CHAT_PROVIDER=openai|groq|gemini|anthropic    (default: openai)
 *   PROJECT_PROVIDER=openai|groq|gemini|anthropic (default: openai)
 *   BUILD_PROVIDER=openai|groq|gemini|anthropic   (default: anthropic)
 *
 *   CHAT_MODEL=...                      (optional — overrides provider default for chat)
 *   PROJECT_MODEL=...                   (optional — overrides provider default for project)
 *   BUILD_MODEL=...                     (optional — overrides provider default for build; Sonnet recommended)
 *
 * Provider credentials:
 *   OPENAI_API_KEY=sk-...               (required if any mode uses openai)
 *   GROQ_API_KEY=gsk_...                (required if any mode uses groq)
 *   GEMINI_API_KEY=...                  (required if any mode uses gemini)
 *   ADVISOR_ANTHROPIC_API_KEY=sk-ant-...  (required if any mode uses anthropic)
 *     Named with an ADVISOR_ prefix so it never collides with the Claude Code
 *     CLI, which treats a plain ANTHROPIC_API_KEY as its own credential.
 *
 * docExtract shares the "project" config since it operates on project data.
 */

import "server-only";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

export type LLMProvider = "openai" | "groq" | "gemini" | "anthropic" | "openrouter";
export type LLMMode = "chat" | "project" | "build";

export interface LLMConfig {
  client: OpenAI;
  model: string;
  provider: LLMProvider;
  /** Native Anthropic client, present only when provider === "anthropic".
   *  The OpenAI-compatible endpoint cannot express `cache_control`, so the
   *  Anthropic path uses its own SDK to get prompt caching — worth ~40-60% of
   *  input spend on retrieval-heavy runs. Absent for every other provider. */
  anthropic?: Anthropic;
}

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
// Anthropic exposes an OpenAI-compatible chat-completions endpoint at this URL.
// Auth uses the standard `Authorization: Bearer <key>` header that the OpenAI
// SDK sends. See https://docs.anthropic.com/en/api/openai-sdk
const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1/";

/**
 * The advisor's Anthropic key. Renamed from ANTHROPIC_API_KEY (Dec 2026) so it
 * can't leak into the Claude Code CLI's environment. Fail loudly if only the
 * old name is present rather than surfacing a confusing auth error later.
 */
function anthropicApiKey(): string | undefined {
  const key = process.env.ADVISOR_ANTHROPIC_API_KEY;
  if (!key && process.env.ANTHROPIC_API_KEY) {
    throw new Error(
      "ANTHROPIC_API_KEY was renamed to ADVISOR_ANTHROPIC_API_KEY (and ANTHROPIC_MODEL to ADVISOR_ANTHROPIC_MODEL). Rename them in .env.",
    );
  }
  return key;
}
// OpenRouter — unified OpenAI-compatible gateway to many vendors' models.
// Model names use `<vendor>/<model>` slugs (e.g. anthropic/claude-sonnet-4.5).
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

const VALID_PROVIDERS: readonly LLMProvider[] = ["openai", "groq", "gemini", "anthropic", "openrouter"];

const globalForLLM = globalThis as unknown as {
  _llmClients?: Map<LLMProvider, OpenAI>;
  _llmLogged?: Set<string>;
};
if (!globalForLLM._llmClients) globalForLLM._llmClients = new Map();
if (!globalForLLM._llmLogged) globalForLLM._llmLogged = new Set();

function clientFor(provider: LLMProvider): OpenAI {
  const cache = globalForLLM._llmClients!;
  const cached = cache.get(provider);
  if (cached) return cached;

  let client: OpenAI;
  if (provider === "groq") {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      throw new Error(
        "GROQ_API_KEY is not set. Required when any of CHAT_PROVIDER, PROJECT_PROVIDER, or BUILD_PROVIDER is 'groq'.",
      );
    }
    client = new OpenAI({ apiKey, baseURL: GROQ_BASE_URL });
  } else if (provider === "gemini") {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "GEMINI_API_KEY is not set. Required when any of CHAT_PROVIDER, PROJECT_PROVIDER, or BUILD_PROVIDER is 'gemini'.",
      );
    }
    client = new OpenAI({ apiKey, baseURL: GEMINI_BASE_URL });
  } else if (provider === "anthropic") {
    const apiKey = anthropicApiKey();
    if (!apiKey) {
      throw new Error(
        "ADVISOR_ANTHROPIC_API_KEY is not set. Required when any of CHAT_PROVIDER, PROJECT_PROVIDER, or BUILD_PROVIDER is 'anthropic'.",
      );
    }
    client = new OpenAI({ apiKey, baseURL: ANTHROPIC_BASE_URL });
  } else if (provider === "openrouter") {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new Error(
        "OPENROUTER_API_KEY is not set. Required when any of CHAT_PROVIDER, PROJECT_PROVIDER, or BUILD_PROVIDER is 'openrouter'.",
      );
    }
    client = new OpenAI({
      apiKey,
      baseURL: OPENROUTER_BASE_URL,
      defaultHeaders: {
        "HTTP-Referer": "https://github.com/OpenG2P/g2p-advisor-v2",
        "X-Title": "g2p-advisor",
      },
    });
  } else {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
    client = new OpenAI({ apiKey });
  }
  cache.set(provider, client);
  return client;
}

const PROVIDER_ENV: Record<LLMMode, string> = {
  chat: "CHAT_PROVIDER",
  project: "PROJECT_PROVIDER",
  build: "BUILD_PROVIDER",
};

const MODEL_ENV: Record<LLMMode, string> = {
  chat: "CHAT_MODEL",
  project: "PROJECT_MODEL",
  build: "BUILD_MODEL",
};

// Build mode produces real code, so default to Anthropic + Sonnet rather than
// inheriting "openai" from the cheap-default. Chat / Project still default to
// "openai" for backward compatibility.
const PROVIDER_DEFAULT: Record<LLMMode, LLMProvider> = {
  chat: "openrouter",
  project: "openrouter",
  build: "openrouter",
};

function providerForMode(mode: LLMMode): LLMProvider {
  const envName = PROVIDER_ENV[mode];
  const raw = (process.env[envName] ?? PROVIDER_DEFAULT[mode]).toLowerCase();
  if (!VALID_PROVIDERS.includes(raw as LLMProvider)) {
    throw new Error(`Invalid ${envName}=${raw}. Use one of: ${VALID_PROVIDERS.join(", ")}.`);
  }
  return raw as LLMProvider;
}

function modelForMode(mode: LLMMode, provider: LLMProvider): string {
  const override = process.env[MODEL_ENV[mode]];
  if (override) return override;
  // Build mode wants the strongest available model per provider; chat/project
  // inherit the provider's generic default.
  if (mode === "build") {
    if (provider === "groq") return process.env.GROQ_MODEL ?? "llama-3.3-70b-versatile";
    if (provider === "gemini") return process.env.GEMINI_MODEL ?? "gemini-2.5-pro";
    if (provider === "anthropic") return process.env.ADVISOR_ANTHROPIC_MODEL ?? "claude-sonnet-4-6";
    if (provider === "openrouter") return process.env.OPENROUTER_MODEL ?? "anthropic/claude-sonnet-4.5";
    return process.env.OPENAI_MODEL ?? "gpt-4o";
  }
  if (provider === "groq") return process.env.GROQ_MODEL ?? "llama-3.3-70b-versatile";
  if (provider === "gemini") return process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
  if (provider === "anthropic") return process.env.ADVISOR_ANTHROPIC_MODEL ?? "claude-sonnet-4-6";
  if (provider === "openrouter") return process.env.OPENROUTER_MODEL ?? "anthropic/claude-sonnet-4.5";
  return process.env.OPENAI_MODEL ?? "gpt-4o-mini";
}

/**
 * Some models deprecate the `temperature` request parameter (notably
 * Anthropic Claude Opus 4.7+, which 400s when temperature is passed).
 * Returns an object you can spread into a chat-completions request:
 *   - `{ temperature: <value> }` for models that accept it
 *   - `{}` for models that don't.
 */
export function temperatureParam(model: string, value: number): { temperature?: number } {
  if (/^claude-opus-4-7/i.test(model)) return {};
  return { temperature: value };
}

export function getLLM(mode: LLMMode): LLMConfig {
  const provider = providerForMode(mode);
  const model = modelForMode(mode, provider);
  const client = clientFor(provider);

  // Log once per (mode, provider, model) so the operator can confirm what's
  // running without flooding the console.
  const key = `${mode}|${provider}|${model}`;
  if (!globalForLLM._llmLogged!.has(key)) {
    globalForLLM._llmLogged!.add(key);
    console.log(`[llm] mode=${mode} provider=${provider} model=${model}`);
  }
  // For Anthropic, also hand back a native client so the tool loop can use
  // prompt caching (`cache_control`), which the OpenAI-compat endpoint cannot
  // express. Same key, same model — only the wire protocol differs.
  const anthropic =
    provider === "anthropic" ? new Anthropic({ apiKey: anthropicApiKey() }) : undefined;

  return { client, model, provider, anthropic };
}
