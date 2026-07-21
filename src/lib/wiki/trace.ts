import "server-only";
import type { ToolCallObservation } from "../llm/tools";
import type { RetrievalHit } from "../gap/gapRecord";
import { getWikiClient } from "./client";

/**
 * Reconstruct the retrieval trace for one answer from the tool calls the model
 * made. Which pages did retrieval surface (and at what score), and which did the
 * model actually open?
 *
 * `wiki_get_page` args give the fetched slugs directly. For scores we re-run each
 * distinct `wiki_search` query against the (deterministic) wiki index — cheap,
 * no LLM, and it yields the exact scores the model saw. This is safe under
 * concurrent requests (no shared mutation), unlike patching the client.
 *
 * The trace is the diagnostic that lets triage separate a retrieval-miss (page
 * never ranked) from a synthesis-miss (page fetched but its content unused).
 */
export async function buildRetrievalTrace(toolCalls: ToolCallObservation[]): Promise<RetrievalHit[]> {
  const fetched = new Set<string>();
  const queries = new Set<string>();

  for (const tc of toolCalls) {
    const args = (tc.arguments ?? {}) as Record<string, unknown>;
    if (tc.name === "wiki_get_page" && typeof args.slug === "string") fetched.add(args.slug);
    if (tc.name === "wiki_search" && typeof args.query === "string" && args.query.trim()) {
      queries.add(args.query.trim());
    }
  }

  const bestScore = new Map<string, number>();
  const wiki = getWikiClient();
  for (const q of queries) {
    try {
      for (const hit of await wiki.search(q, 15)) {
        const prev = bestScore.get(hit.slug);
        if (prev === undefined || hit.score > prev) bestScore.set(hit.slug, hit.score);
      }
    } catch {
      // A failed re-search just means that query contributes no scores.
    }
  }

  const slugs = new Set<string>([...bestScore.keys(), ...fetched]);
  return [...slugs]
    .map((slug) => ({
      slug,
      score: Number((bestScore.get(slug) ?? 0).toFixed(5)),
      fetched: fetched.has(slug),
    }))
    .sort((a, b) => Number(b.fetched) - Number(a.fetched) || b.score - a.score);
}
