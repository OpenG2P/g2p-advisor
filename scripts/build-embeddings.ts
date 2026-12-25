/**
 * Build the wiki embedding index for semantic search (Stage 2).
 *
 * Embeds every wiki page (title + body) with bge-small-en-v1.5 via
 * Transformers.js and writes data/wiki-embeddings.json. Incremental: pages
 * whose content hash is unchanged since the last build keep their existing
 * vector, so re-runs after a small wiki change are cheap.
 *
 * Run this after the wiki content changes (e.g. after ./update.sh). The model
 * (~130 MB) downloads once on first run and is cached under node_modules.
 *
 * Usage:  npm run build:embeddings
 *   WIKI_PATH             path to the g2p-wiki clone (default ../g2p-wiki)
 *   WIKI_EMBEDDINGS_PATH  output file (default data/wiki-embeddings.json)
 */

import "dotenv/config";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { getAllSearchablePages, searchText } from "../src/lib/wiki/client";
import { embedText, embeddingsPath, EMBED_DIM, EMBED_MODEL } from "../src/lib/wiki/embeddings";

interface EmbeddingFile {
  model: string;
  dim: number;
  built_at: string;
  pages: { slug: string; hash: string; vector: number[] }[];
}

function contentHash(title: string, body: string): string {
  return createHash("sha256").update(`${title}\n${body}`).digest("hex").slice(0, 16);
}

async function loadPrior(path: string): Promise<Map<string, { hash: string; vector: number[] }>> {
  const prior = new Map<string, { hash: string; vector: number[] }>();
  try {
    const file = JSON.parse(await readFile(path, "utf8")) as EmbeddingFile;
    if (file.model === EMBED_MODEL) {
      for (const p of file.pages) prior.set(p.slug, { hash: p.hash, vector: p.vector });
    }
  } catch {
    // no prior index — build fresh
  }
  return prior;
}

async function main(): Promise<void> {
  const outPath = embeddingsPath();
  const pages = await getAllSearchablePages();
  console.error(`[embeddings] ${pages.length} pages | model=${EMBED_MODEL} | out=${outPath}`);

  const prior = await loadPrior(outPath);
  const outPages: EmbeddingFile["pages"] = [];
  let embedded = 0;
  let reused = 0;

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (!page.slug) continue;
    // Cap body length fed to the model — bge handles ~512 tokens; the lead of
    // a page carries its topic. Title + first ~2000 chars is plenty for recall.
    const body = searchText(page.body);
    const text = `${page.title}\n\n${body.slice(0, 2000)}`;
    const hash = contentHash(page.title, body);
    const cached = prior.get(page.slug);
    if (cached && cached.hash === hash) {
      outPages.push({ slug: page.slug, hash, vector: cached.vector });
      reused++;
      continue;
    }
    const vector = await embedText(text, false);
    outPages.push({ slug: page.slug, hash, vector });
    embedded++;
    if (embedded % 25 === 0) console.error(`  embedded ${embedded} (reused ${reused}) …`);
  }

  const file: EmbeddingFile = {
    model: EMBED_MODEL,
    dim: EMBED_DIM,
    built_at: new Date().toISOString(),
    pages: outPages,
  };
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(file));
  console.error(`[embeddings] done — ${embedded} embedded, ${reused} reused, ${outPages.length} total → ${outPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
