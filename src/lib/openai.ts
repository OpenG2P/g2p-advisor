/**
 * Singleton OpenAI client for server-side use. Cached on globalThis so dev
 * hot-reload doesn't churn connections.
 */

import "server-only";
import OpenAI from "openai";

const globalForOpenAI = globalThis as unknown as { _openai?: OpenAI };

export function getOpenAI(): OpenAI {
  if (!globalForOpenAI._openai) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
    globalForOpenAI._openai = new OpenAI({ apiKey });
  }
  return globalForOpenAI._openai;
}

export const MODEL = process.env.OPENAI_MODEL ?? "gpt-4o-mini";
