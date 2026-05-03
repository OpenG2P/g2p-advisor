/**
 * Filesystem reader for the g2p-wiki repo. Path is configured via WIKI_PATH.
 * Exposes simple "read this file as text" plus a helper for the playbook page.
 */

import "server-only";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const WIKI_PATH = process.env.WIKI_PATH ?? "../g2p-wiki";

function wikiPath(...parts: string[]): string {
  return resolve(process.cwd(), WIKI_PATH, ...parts);
}

export async function readWikiFile(relPath: string): Promise<string> {
  return readFile(wikiPath(relPath), "utf8");
}

/**
 * The Registry use-case-implementation playbook lives in the wiki via the
 * gitbook ingest. The synthesised source page is at:
 *   wiki/sources/source-gitbook-products-registry-registry-use-case-implementation.md
 * But for Phase 1 walkthrough we want the original (richer) source content,
 * which lives under raw/ as the mirrored gitbook file.
 */
export async function readPlaybookRaw(): Promise<string> {
  const candidates = [
    "raw/gitbook/products/registry/registry/use-case-implementation.md",
  ];
  for (const c of candidates) {
    try {
      return await readWikiFile(c);
    } catch {
      // try next
    }
  }
  throw new Error(
    `Playbook not found in wiki. Looked under ${candidates.join(", ")}. ` +
      `Ensure WIKI_PATH points to a g2p-wiki checkout that has been ingested (npm run ingest:gitbook in g2p-wiki/tools).`,
  );
}

/**
 * Build a brief context blob from the wiki for use as system context for chat
 * mode and project mode. Includes CLAUDE.md (the wiki schema) plus the wiki
 * index so the model can navigate.
 */
export async function readWikiContextBundle(): Promise<{ claudeMd: string; index: string }> {
  const claudeMd = await readWikiFile("CLAUDE.md").catch(() => "");
  const index = await readWikiFile("wiki/index.md").catch(() => "");
  return { claudeMd, index };
}
