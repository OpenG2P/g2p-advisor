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

export type PageType = "concept" | "entity" | "source" | "comparison" | "playbook" | "flow";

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

export interface GrepHit {
  /** Path relative to the wiki repo root (e.g. "wiki/concepts/foo.md" or "raw/gitbook/bar.md"). */
  path: string;
  /** Line number (1-based) of the match. */
  line: number;
  /** The matched line plus a few lines of context, joined with newlines. */
  snippet: string;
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

  /**
   * Regex grep across markdown files. By default scans both wiki/ and raw/.
   * `pathPrefix` (e.g. "raw/gitbook" or "wiki/concepts") narrows the scan.
   */
  grep(pattern: string, opts?: { pathPrefix?: string; maxHits?: number; contextLines?: number }): Promise<GrepHit[]>;

  /**
   * Read a file from raw/ by relative path (e.g. "gitbook/products/registry/registry/use-case-implementation.md").
   * Path-traversal protected — only files under raw/ are accessible. Returns null if not found.
   */
  readRaw(relPath: string): Promise<{ path: string; body: string } | null>;
}

// --- FilesystemWikiClient ---------------------------------------------------

const TYPE_DIRS: Record<PageType, string> = {
  concept: "concepts",
  entity: "entities",
  source: "sources",
  comparison: "comparisons",
  playbook: "playbooks",
  flow: "flows",
};

function wikiPath(...parts: string[]): string {
  return resolve(process.cwd(), WIKI_PATH, ...parts);
}

/**
 * Extract a short one-line summary from a page, used by listByType so the
 * model gets the same browse-at-a-glance signal that wiki/index.md provides
 * — but on demand, per-category, without the up-front token cost.
 *
 * Priority:
 *   1. Frontmatter `summary` or `description` if present
 *   2. First paragraph after a `## Summary` heading (synthesised pages follow this convention)
 *   3. First non-heading, non-empty paragraph of the body
 * Truncated to ~220 chars on a word boundary.
 */
function extractSummary(page: WikiPage): string | undefined {
  const meta = page.meta;
  const fmSummary =
    typeof meta.summary === "string" && meta.summary.trim()
      ? meta.summary.trim()
      : typeof meta.description === "string" && meta.description.trim()
        ? meta.description.trim()
        : undefined;
  if (fmSummary) return truncate(fmSummary, 220);

  // Try the "## Summary" section.
  const summaryMatch = page.body.match(/^##\s+Summary\s*\n+([\s\S]+?)(?:\n##\s|\n$|$)/m);
  if (summaryMatch) {
    const text = summaryMatch[1].trim().replace(/\n+/g, " ");
    if (text) return truncate(text, 220);
  }

  // Fallback: first non-heading paragraph.
  const lines = page.body.split("\n");
  let para: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (para.length) break;
      continue;
    }
    if (trimmed.startsWith("#")) {
      if (para.length) break;
      continue;
    }
    para.push(trimmed);
  }
  if (para.length) return truncate(para.join(" "), 220);
  return undefined;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.7 ? cut.slice(0, lastSpace) : cut) + "…";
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
    // Tokenization preserves dots so version strings like "4.0.0" survive as
    // single tokens. Also preserves slashes (paths) and a few other chars
    // that show up in identifiers. Strips quotes, brackets, punctuation that
    // wouldn't help a substring match.
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/[^a-z0-9._/+\-_]/g, ""))
      .filter((t) => t.length >= 2);
    if (terms.length === 0) return [];

    const hits: SearchHit[] = [];
    for (const page of cache.pages) {
      const titleLower = page.title.toLowerCase();
      const bodyLower = page.body.toLowerCase();
      let bodyScore = 0;
      let titleHits = 0;
      let bestExcerptStart = -1;
      let bestExcerptScore = -1;
      for (const t of terms) {
        let from = 0;
        let perTermBodyHits = 0;
        while (true) {
          const i = bodyLower.indexOf(t, from);
          if (i < 0) break;
          perTermBodyHits++;
          if (perTermBodyHits > bestExcerptScore) {
            bestExcerptScore = perTermBodyHits;
            bestExcerptStart = i;
          }
          from = i + t.length;
        }
        // Cap per-term body contribution at 5 — long pages that mention the
        // term many times shouldn't drown out shorter, more on-point pages.
        // Hits 1..5 each contribute 1 to the score; hits 6+ contribute 0.
        // (An earlier comment claimed sqrt-style decay; the implementation
        // is a hard cap, which is simpler and behaves well in practice.)
        bodyScore += Math.min(perTermBodyHits, 5);
        if (titleLower.includes(t)) titleHits++;
      }
      // Title hits are strong evidence the page is on-topic. Weight them
      // heavily relative to body mentions.
      const score = bodyScore + titleHits * 15;
      if (score > 0) {
        // Excerpt = ~600 chars centred on the best hit, snapped to the nearest
        // paragraph boundary so the model sees a coherent block instead of a
        // sentence cut mid-word.
        const center = bestExcerptStart >= 0 ? bestExcerptStart : 0;
        const rawStart = Math.max(0, center - 200);
        const rawEnd = Math.min(page.body.length, center + 400);
        // Snap start back to the previous double newline (paragraph break) if any.
        const prevBreak = page.body.lastIndexOf("\n\n", rawStart);
        const start = prevBreak >= 0 && rawStart - prevBreak < 200 ? prevBreak + 2 : rawStart;
        // Snap end forward to the next double newline.
        const nextBreak = page.body.indexOf("\n\n", rawEnd);
        const end = nextBreak >= 0 && nextBreak - rawEnd < 200 ? nextBreak : rawEnd;
        const excerpt = page.body.slice(start, end).trim();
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
        summary: extractSummary(p),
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

  async grep(
    pattern: string,
    opts?: { pathPrefix?: string; maxHits?: number; contextLines?: number },
  ): Promise<GrepHit[]> {
    const maxHits = Math.max(1, Math.min(200, opts?.maxHits ?? 60));
    const contextLines = Math.max(0, Math.min(5, opts?.contextLines ?? 2));
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, "im");
    } catch (e) {
      throw new Error(`invalid regex: ${(e as Error).message}`);
    }
    const repoRoot = wikiPath();
    const wantedPrefix = opts?.pathPrefix?.replace(/\\/g, "/") ?? "";
    const roots = wantedPrefix
      ? [resolve(repoRoot, wantedPrefix)]
      : [wikiPath("wiki"), wikiPath("raw")];
    const hits: GrepHit[] = [];

    async function walk(dir: string): Promise<void> {
      if (hits.length >= maxHits) return;
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        if (hits.length >= maxHits) return;
        if (name.startsWith(".") || name === "node_modules") continue;
        const full = join(dir, name);
        let s;
        try {
          s = await stat(full);
        } catch {
          continue;
        }
        if (s.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!name.endsWith(".md") && !name.endsWith(".yaml") && !name.endsWith(".yml")) continue;
        let content: string;
        try {
          content = await readFile(full, "utf8");
        } catch {
          continue;
        }
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (!regex.test(lines[i])) continue;
          const start = Math.max(0, i - contextLines);
          const end = Math.min(lines.length, i + contextLines + 1);
          const snippet = lines.slice(start, end).join("\n");
          const rel = full.startsWith(repoRoot) ? full.slice(repoRoot.length + 1) : full;
          hits.push({ path: rel.replace(/\\/g, "/"), line: i + 1, snippet });
          if (hits.length >= maxHits) return;
        }
      }
    }

    for (const root of roots) await walk(root);
    return hits;
  }

  async readRaw(relPath: string): Promise<{ path: string; body: string } | null> {
    // Allow callers to pass either "raw/foo/bar.md" or "foo/bar.md" — normalise.
    const normalised = relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^raw\//, "");
    if (normalised.includes("..")) return null;
    const rawRoot = wikiPath("raw");
    const abs = resolve(rawRoot, normalised);
    // Path-traversal guard: resolved path must stay under rawRoot.
    if (!abs.startsWith(rawRoot + "/") && abs !== rawRoot) return null;
    const body = await readFile(abs, "utf8").catch(() => null);
    if (body == null) return null;
    return { path: `raw/${normalised}`, body };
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
