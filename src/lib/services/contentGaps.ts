/**
 * Content-gap capture for Chat mode.
 *
 * When a user confirms (in chat) that a topic missing from the wiki should be
 * flagged for the documentation authors, the LLM calls `flag_wiki_gap` and the
 * dispatcher writes a structured entry into `content-gaps.md`.
 *
 * File-based by deliberate choice — single-tenant low-concurrency advisor
 * doesn't need a DB table for this. The file is markdown, diffable in git,
 * and shaped like `g2p-wiki/wiki/research-queue.md` so promotion later is a
 * copy-paste-with-light-edit operation.
 *
 * Path: CONTENT_GAPS_PATH env var, default <repo-root>/content-gaps.md.
 */

import "server-only";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface WikiGapEntry {
  topic: string;
  user_question: string;
  what_wiki_says: string;
  what_would_help: string;
  /** Email or display name of the user who confirmed flagging the gap. */
  user_identity?: string;
}

const FILE_HEADER = `# Content Gaps

Raw, user-confirmed gaps surfaced in advisor Chat-mode sessions. Each entry
was approved by the user before being written ("Should I flag this gap to the
authors? — yes"). Reviewed periodically and promoted to
\`g2p-wiki/wiki/research-queue.md\` by an admin.

## Pending

`;

const PROMOTED_SECTION = `

## Promoted / Resolved

(Move entries here by hand once they've been added to research-queue.md or
otherwise addressed.)
`;

function gapsFilePath(): string {
  if (process.env.CONTENT_GAPS_PATH) return process.env.CONTENT_GAPS_PATH;
  return resolve(process.cwd(), "content-gaps.md");
}

function slugify(topic: string): string {
  return (
    topic
      .toLowerCase()
      .replace(/[^a-z0-9\s-]+/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60) || "gap"
  );
}

/**
 * In-process serialisation. Multiple chat tabs in one Node process can hit
 * appendContentGap concurrently; this guarantees they don't interleave.
 * Cross-process concurrency (multiple node workers) isn't engineered for —
 * acceptable trade for a single-tenant advisor at <10 concurrent users.
 */
let writeQueue: Promise<void> = Promise.resolve();

async function ensureFile(path: string): Promise<void> {
  try {
    await readFile(path, "utf8");
  } catch {
    await writeFile(path, FILE_HEADER + PROMOTED_SECTION, "utf8");
  }
}

function formatEntry(gap: WikiGapEntry, now: Date): string {
  const slug = slugify(gap.topic);
  const ts = now.toISOString();
  const lines = [
    `### ${ts} — ${slug}`,
    gap.user_identity ? `- **User:** ${gap.user_identity}` : null,
    `- **Topic:** ${gap.topic}`,
    `- **User question:** ${gap.user_question}`,
    `- **What the wiki said:** ${gap.what_wiki_says}`,
    `- **What would help:** ${gap.what_would_help}`,
    "",
  ].filter((l): l is string => l !== null);
  return lines.join("\n") + "\n";
}

/**
 * Append a new gap entry under `## Pending`. The "Promoted / Resolved"
 * footer is preserved by reading + rewriting the file. Serialised across
 * concurrent calls in this process.
 */
export async function appendContentGap(gap: WikiGapEntry): Promise<void> {
  const path = gapsFilePath();
  const now = new Date();
  const entry = formatEntry(gap, now);

  // Chain onto the queue — sequential writes only.
  const job = writeQueue.then(async () => {
    await ensureFile(path);
    const current = await readFile(path, "utf8");
    // Insert the entry at the END of the `## Pending` section, just before
    // `## Promoted / Resolved` (or at end of file if that section is missing).
    const promotedIdx = current.indexOf("## Promoted");
    let next: string;
    if (promotedIdx >= 0) {
      next = current.slice(0, promotedIdx).replace(/\s*$/, "\n\n") + entry + current.slice(promotedIdx);
    } else {
      next = current.replace(/\s*$/, "\n\n") + entry;
    }
    await writeFile(path, next, "utf8");
    console.log(`[contentGaps] appended gap: ${gap.topic} → ${path}`);
  });
  // Don't let one failing write break the queue for the next one.
  writeQueue = job.catch(() => undefined);
  await job;
}

/** Exposed for diagnostics / tests; resolves to the file path that would be written. */
export function getContentGapsPath(): string {
  return gapsFilePath();
}
