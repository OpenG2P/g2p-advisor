/**
 * Typed access layer over the g2p-wiki repository on disk.
 *
 * Replaces the previous direct-filesystem reads scattered through the codebase.
 * Both Chat-mode and Project-mode handlers go through this client; that's how
 * we expose wiki access to the LLM as OpenAI tools.
 *
 * The advisor never reads `raw/` directly — playbooks are mirrored verbatim
 * into `wiki/playbooks/` by the wiki's `mirror:playbooks` step, and everything
 * else lives in `wiki/{sources,entities,concepts,comparisons,playbooks}/`.
 */

import "server-only";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import matter from "gray-matter";

const WIKI_PATH = process.env.WIKI_PATH ?? "../g2p-wiki";

export type PageType = "concept" | "entity" | "source" | "comparison" | "playbook";

export interface WikiPage {
  slug: string;
  type: PageType | "index" | "log" | "overview";
  title: string;
  body: string;
  /** Frontmatter as a flat object. */
  meta: Record<string, unknown>;
  /** Path under wiki/ (e.g. "concepts/concept-eligibility.md"). */
  path: string;
}

export interface WikiPageRef {
  slug: string;
  type: string;
  title: string;
  /** First-line summary if known (from index or page body). */
  summary?: string;
}

export interface SearchHit extends WikiPageRef {
  /** Match score (higher is better — used to rank). */
  score: number;
  /** Up to ~200-char excerpt around the best match. */
  excerpt: string;
}

export interface WikiClient {
  /** Returns the playbook page text + frontmatter for a given product. */
  getPlaybook(product: string): Promise<WikiPage | null>;

  /** Fetch a wiki page by slug. Returns null if not found. */
  getPage(slug: string): Promise<WikiPage | null>;

  /** Substring search across all page bodies. Ranked by hit count + title boost. */
  search(query: string, limit?: number): Promise<SearchHit[]>;

  /** Enumerate all pages of a given type (slug + title only). */
  listByType(type: PageType): Promise<WikiPageRef[]>;

  /** Read frontmatter `related` and return those pages. */
  getRelatedTo(slug: string): Promise<WikiPage[]>;

  /** Top-level navigation files: CLAUDE.md schema and wiki/index.md catalog. */
  getContextBundle(): Promise<{ claudeMd: string; index: string }>;
}

// --- FilesystemWikiClient ---------------------------------------------------

const TYPE_DIRS: Record<PageType, string> = {
  concept: "concepts",
  entity: "entities",
  source: "sources",
  comparison: "comparisons",
  playbook: "playbooks",
};

function wikiPath(...parts: string[]): string {
  return resolve(process.cwd(), WIKI_PATH, ...parts);
}

async function readPageFile(absPath: string): Promise<WikiPage | null> {
  let text: string;
  try {
    text = await readFile(absPath, "utf8");
  } catch {
    return null;
  }
  const parsed = matter(text);
  const meta = parsed.data as Record<string, unknown>;
  const slug = typeof meta.slug === "string" ? meta.slug : "";
  const type = typeof meta.type === "string" ? (meta.type as WikiPage["type"]) : "source";
  const title = typeof meta.title === "string" ? meta.title : slug;
  const wikiRoot = wikiPath("wiki");
  const rel = absPath.startsWith(wikiRoot) ? absPath.slice(wikiRoot.length + 1) : absPath;
  return { slug, type, title, body: parsed.content, meta, path: rel };
}

/**
 * Build an in-memory index of all wiki pages on first access. Cached on
 * globalThis so dev hot-reload doesn't re-walk the wiki tree on every request.
 * Cache invalidates after CACHE_TTL_MS.
 */
const CACHE_TTL_MS = 30_000;

interface PageCacheEntry {
  builtAt: number;
  pages: WikiPage[];
  bySlug: Map<string, WikiPage>;
}

const globalForWiki = globalThis as unknown as { _wikiCache?: PageCacheEntry };

async function loadAllPages(): Promise<PageCacheEntry> {
  const cached = globalForWiki._wikiCache;
  if (cached && Date.now() - cached.builtAt < CACHE_TTL_MS) return cached;

  const pages: WikiPage[] = [];
  const wikiRoot = wikiPath("wiki");
  for (const subdir of Object.values(TYPE_DIRS)) {
    const dir = join(wikiRoot, subdir);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".md")) continue;
      const page = await readPageFile(join(dir, name));
      if (page) pages.push(page);
    }
  }

  const bySlug = new Map<string, WikiPage>();
  for (const p of pages) {
    if (p.slug) bySlug.set(p.slug, p);
  }

  const entry: PageCacheEntry = { builtAt: Date.now(), pages, bySlug };
  globalForWiki._wikiCache = entry;
  return entry;
}

class FilesystemWikiClient implements WikiClient {
  async getPlaybook(product: string): Promise<WikiPage | null> {
    // Convention: playbooks are mirrored as wiki/playbooks/playbook-<product>-use-case-implementation.md
    const slug = `playbook-${product}-use-case-implementation`;
    return this.getPage(slug);
  }

  async getPage(slug: string): Promise<WikiPage | null> {
    const cache = await loadAllPages();
    return cache.bySlug.get(slug) ?? null;
  }

  async search(query: string, limit = 10): Promise<SearchHit[]> {
    const cache = await loadAllPages();
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/[^a-z0-9_-]/g, ""))
      .filter((t) => t.length >= 2);
    if (terms.length === 0) return [];

    const hits: SearchHit[] = [];
    for (const page of cache.pages) {
      const titleLower = page.title.toLowerCase();
      const bodyLower = page.body.toLowerCase();
      let score = 0;
      let bestExcerptStart = -1;
      let bestExcerptScore = -1;
      for (const t of terms) {
        let from = 0;
        while (true) {
          const i = bodyLower.indexOf(t, from);
          if (i < 0) break;
          score += 1;
          if (score > bestExcerptScore) {
            bestExcerptScore = score;
            bestExcerptStart = i;
          }
          from = i + t.length;
        }
        if (titleLower.includes(t)) score += 5;
      }
      if (score > 0) {
        const start = bestExcerptStart >= 0 ? Math.max(0, bestExcerptStart - 60) : 0;
        const excerpt = page.body.slice(start, start + 220).replace(/\s+/g, " ").trim();
        hits.push({
          slug: page.slug,
          type: page.type,
          title: page.title,
          score,
          excerpt,
        });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  async listByType(type: PageType): Promise<WikiPageRef[]> {
    const cache = await loadAllPages();
    return cache.pages
      .filter((p) => p.type === type)
      .map((p) => ({
        slug: p.slug,
        type: p.type,
        title: p.title,
      }))
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async getRelatedTo(slug: string): Promise<WikiPage[]> {
    const page = await this.getPage(slug);
    if (!page) return [];
    const related = Array.isArray(page.meta.related) ? (page.meta.related as unknown[]) : [];
    const out: WikiPage[] = [];
    for (const r of related) {
      if (typeof r !== "string") continue;
      const p = await this.getPage(r);
      if (p) out.push(p);
    }
    return out;
  }

  async getContextBundle(): Promise<{ claudeMd: string; index: string }> {
    const claudeMd = await readFile(wikiPath("CLAUDE.md"), "utf8").catch(() => "");
    const index = await readFile(wikiPath("wiki", "index.md"), "utf8").catch(() => "");
    return { claudeMd, index };
  }
}

export function getWikiClient(): WikiClient {
  return new FilesystemWikiClient();
}

// Lightweight check — used by the playbook parser to avoid trying to parse a
// missing playbook page at startup. Doesn't throw.
export async function wikiHealthCheck(): Promise<{ ok: boolean; message?: string }> {
  try {
    const s = await stat(wikiPath("wiki", "playbooks"));
    if (!s.isDirectory()) return { ok: false, message: "wiki/playbooks/ exists but is not a directory" };
    return { ok: true };
  } catch {
    return {
      ok: false,
      message:
        `wiki/playbooks/ not found at ${wikiPath("wiki", "playbooks")}. ` +
        `Run \`npm run mirror:playbooks\` in g2p-wiki/tools to create it.`,
    };
  }
}
