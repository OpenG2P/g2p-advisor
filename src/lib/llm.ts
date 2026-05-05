/**
 * Multi-provider LLM client factory.
 *
 * All providers reached through the OpenAI SDK — Groq, Gemini, and Anthropic
 * all expose OpenAI-compatible endpoints, so we just override baseURL:
 *   - "openai"     → api.openai.com,                                  default model: OPENAI_MODEL    or gpt-4o-mini
 *   - "groq"       → api.groq.com/openai/v1,                          default model: GROQ_MODEL      or llama-3.3-70b-versatile
 *   - "gemini"     → generativelanguage.googleapis.com/v1beta/openai, default model: GEMINI_MODEL    or gemini-2.5-flash
 *   - "anthropic"  → api.anthropic.com/v1,                            default model: ANTHROPIC_MODEL or claude-sonnet-4-6
 *
 * Per-mode selection (so Chat-mode and Project-mode can run different
 * provider/model combos — the recommended setup for serious project work is
 * gemini+flash for chat, anthropic+sonnet for project):
 *
 *   CHAT_PROVIDER=openai|groq|gemini|anthropic    (default: openai)
 *   PROJECT_PROVIDER=openai|groq|gemini|anthropic (default: openai)
 *
 *   CHAT_MODEL=...                      (optional — overrides provider default for chat)
 *   PROJECT_MODEL=...                   (optional — overrides provider default for project)
 *
 * Provider credentials:
 *   OPENAI_API_KEY=sk-...               (required if any mode uses openai)
 *   GROQ_API_KEY=gsk_...                (required if any mode uses groq)
 *   GEMINI_API_KEY=...                  (required if any mode uses gemini)
 *   ANTHROPIC_API_KEY=sk-ant-...        (required if any mode uses anthropic)
 *
 * docExtract shares the "project" config since it operates on project data.
 */

import "server-only";
import OpenAI from "openai";

export type LLMProvider = "openai" | "groq" | "gemini" | "anthropic";
export type LLMMode = "chat" | "project";

export interface LLMConfig {
  client: OpenAI;
  model: string;
  provider: LLMProvider;
}

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
// Anthropic exposes an OpenAI-compatible chat-completions endpoint at this URL.
// Auth uses the standard `Authorization: Bearer <key>` header that the OpenAI
// SDK sends. See https://docs.anthropic.com/en/api/openai-sdk
const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1/";

const VALID_PROVIDERS: readonly LLMProvider[] = ["openai", "groq", "gemini", "anthropic"];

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
        "GROQ_API_KEY is not set. Required when CHAT_PROVIDER or PROJECT_PROVIDER is 'groq'.",
      );
    }
    client = new OpenAI({ apiKey, baseURL: GROQ_BASE_URL });
  } else if (provider === "gemini") {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "GEMINI_API_KEY is not set. Required when CHAT_PROVIDER or PROJECT_PROVIDER is 'gemini'.",
      );
    }
    client = new OpenAI({ apiKey, baseURL: GEMINI_BASE_URL });
  } else if (provider === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is not set. Required when CHAT_PROVIDER or PROJECT_PROVIDER is 'anthropic'.",
      );
    }
    client = new OpenAI({ apiKey, baseURL: ANTHROPIC_BASE_URL });
  } else {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
    client = new OpenAI({ apiKey });
  }
  cache.set(provider, client);
  return client;
}

function providerForMode(mode: LLMMode): LLMProvider {
  const envName = mode === "chat" ? "CHAT_PROVIDER" : "PROJECT_PROVIDER";
  const raw = (process.env[envName] ?? "openai").toLowerCase();
  if (!VALID_PROVIDERS.includes(raw as LLMProvider)) {
    throw new Error(`Invalid ${envName}=${raw}. Use one of: ${VALID_PROVIDERS.join(", ")}.`);
  }
  return raw as LLMProvider;
}

function modelForMode(mode: LLMMode, provider: LLMProvider): string {
  const override = mode === "chat" ? process.env.CHAT_MODEL : process.env.PROJECT_MODEL;
  if (override) return override;
  if (provider === "groq") return process.env.GROQ_MODEL ?? "llama-3.3-70b-versatile";
  if (provider === "gemini") return process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
  if (provider === "anthropic") return process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-6";
  return process.env.OPENAI_MODEL ?? "gpt-4o-mini";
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
  return { client, model, provider };
}
