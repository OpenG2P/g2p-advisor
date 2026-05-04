/**
 * Multi-provider LLM client factory.
 *
 * All providers reached through the OpenAI SDK — Groq and Gemini both expose
 * OpenAI-compatible endpoints, so we just override baseURL:
 *   - "openai"  → api.openai.com,                                  default model: OPENAI_MODEL or gpt-4o-mini
 *   - "groq"    → api.groq.com/openai/v1,                          default model: GROQ_MODEL   or llama-3.3-70b-versatile
 *   - "gemini"  → generativelanguage.googleapis.com/v1beta/openai, default model: GEMINI_MODEL or gemini-2.5-flash
 *
 * Per-mode selection (so Chat-mode and Project-mode can run different
 * provider/model combos — the typical setup is e.g. gemini+flash for chat,
 * openai+gpt-4o for project):
 *
 *   CHAT_PROVIDER=openai|groq|gemini    (default: openai)
 *   PROJECT_PROVIDER=openai|groq|gemini (default: openai)
 *
 *   CHAT_MODEL=...                      (optional — overrides provider default for chat)
 *   PROJECT_MODEL=...                   (optional — overrides provider default for project)
 *
 * Provider credentials:
 *   OPENAI_API_KEY=sk-...               (required if any mode uses openai)
 *   GROQ_API_KEY=gsk_...                (required if any mode uses groq)
 *   GEMINI_API_KEY=...                  (required if any mode uses gemini)
 *
 * docExtract shares the "project" config since it operates on project data.
 */

import "server-only";
import OpenAI from "openai";

export type LLMProvider = "openai" | "groq" | "gemini";
export type LLMMode = "chat" | "project";

export interface LLMConfig {
  client: OpenAI;
  model: string;
  provider: LLMProvider;
}

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

const VALID_PROVIDERS: readonly LLMProvider[] = ["openai", "groq", "gemini"];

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
