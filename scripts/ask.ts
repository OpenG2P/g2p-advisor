/**
 * CLI harness for the advisor's Chat-mode retrieval + answer path.
 *
 * Runs the EXACT pipeline the web app uses — chatSystemPrompt + runToolLoop +
 * the wiki tools (including the BM25 `wiki_search`) — from the command line.
 * No Next.js, no Postgres, no auth. Use it to test wiki search/answer quality
 * as a real advisor user would experience it, and to see which pages retrieval
 * surfaces for a query.
 *
 * Usage:
 *   npm run ask "does g2p bridge interact with SPAR and for what?"
 *
 * Uses the same provider/model settings as the web app's chat mode (printed
 * on the first line). Requires in .env:
 *   CHAT_PROVIDER             anthropic | openrouter
 *   ADVISOR_ANTHROPIC_API_KEY + ADVISOR_ANTHROPIC_MODEL   (when anthropic)
 *   OPENROUTER_API_KEY + OPENROUTER_MODEL                 (when openrouter)
 *   WIKI_PATH                 (path to the g2p-wiki clone; default ../g2p-wiki)
 */

import "dotenv/config";
import { getWikiClient } from "../src/lib/wiki/client";
import { chatSystemPrompt } from "../src/lib/prompts/chat";
import { getLLM } from "../src/lib/llm";
import { runToolLoop } from "../src/lib/llm/tools";

const DIM = "[2m";
const CYAN = "[36m";
const RESET = "[0m";

async function main(): Promise<void> {
  const question = process.argv.slice(2).join(" ").trim();
  if (!question) {
    console.error('Usage: npm run ask "<your question>"');
    process.exit(1);
  }

  const wiki = getWikiClient();
  const { index } = await wiki.getContextBundle();
  const system = chatSystemPrompt({ index });

  const llm = getLLM("chat");
  console.error(
    `${DIM}[ask] model=${llm.model}  provider=${llm.provider}  wiki=${process.env.WIKI_PATH ?? "../g2p-wiki"}${RESET}\n`,
  );
  console.error(`${DIM}Q: ${question}${RESET}\n`);

  const messages = [
    { role: "system" as const, content: system },
    { role: "user" as const, content: question },
  ];

  const result = await runToolLoop({
    client: llm.client,
    model: llm.model,
    anthropic: llm.anthropic,
    messages,
    temperature: 0.3,
    forceToolOnFirstIteration: true,
    // Final answer streams to stdout.
    onContent: (delta) => process.stdout.write(delta),
    // Tool calls (where BM25 retrieval shows up) print to stderr so they stay
    // visually separate from the answer. Shows the query + a result preview.
    onToolCall: (obs) => {
      const args =
        obs.arguments && typeof obs.arguments === "object"
          ? JSON.stringify(obs.arguments)
          : String(obs.arguments);
      console.error(`\n${CYAN}  → ${obs.name}${RESET} ${args}`);
      console.error(`${DIM}    ${obs.resultPreview.slice(0, 320).replace(/\s+/g, " ")}${RESET}`);
    },
  });

  const u = result.usage;
  const cacheNote = u
    ? ` | tokens in=${u.input} out=${u.output} cache_read=${u.cacheRead} cache_write=${u.cacheWrite}` +
      (u.cacheRead + u.cacheWrite > 0
        ? ` (${((u.cacheRead / Math.max(1, u.cacheRead + u.cacheWrite + u.input)) * 100).toFixed(0)}% of input served from cache)`
        : " (no caching)")
    : "";
  console.error(
    `\n\n${DIM}[ask] done — ${result.iterations} iteration(s), ${result.toolCalls.length} tool call(s)${cacheNote}.${RESET}`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
