/**
 * OpenG2P knowledge MCP server — PROTOTYPE.
 *
 * Exposes the g2p-wiki to any MCP-capable AI tool (Claude Code, Claude Desktop,
 * ChatGPT, Cursor, VS Code/Copilot, ...) over Streamable HTTP. Read-only. The
 * wiki tools are the advisor's own (dispatchTool), so results are identical to
 * the advisor's chat mode: same hybrid search, same top_page auto-fetch.
 *
 *   npm run mcp                      # http://localhost:3333/mcp
 *   MCP_PORT=4000 npm run mcp
 *
 * Register in Claude Code:
 *   claude mcp add --transport http openg2p http://localhost:3333/mcp -s user
 *
 * Exposes:
 *   tools     search_wiki, get_page, list_pages, grep_wiki, read_source,
 *             get_playbook_phase, list_workflows, get_workflow, report_gap,
 *             submit_feedback
 *   prompts   one per workflow in g2p-wiki/workflows/ (slash commands where
 *             the client supports MCP prompts)
 *   server instructions — how to use OpenG2P knowledge
 *
 * Stateless: a fresh McpServer + transport per request, so it scales
 * horizontally and needs no session store. Every tool call is logged to
 * stderr and to data/mcp-calls.jsonl (what people ask = our gap signal);
 * report_gap appends to data/mcp-gaps.jsonl, submit_feedback to
 * data/mcp-feedback.jsonl. `npm run export:gaps` turns all of these (plus chat
 * feedback from Postgres and detected search struggles) into GapRecords for
 * the wiki's `elicit triage`.
 *
 * Every search hit and page carries a public `url` (docs.openg2p.org page,
 * GitHub repo, openg2p.org page) so client-facing output can link to sources.
 */
import "dotenv/config";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import matter from "gray-matter";
import { z } from "zod";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { dispatchTool } from "../src/lib/llm/tools";
import { getWikiClient } from "../src/lib/wiki/client";
import { sliceByPhaseHeader } from "../src/lib/wiki/playbook";

const PORT = Number(process.env.MCP_PORT ?? 3333);
const WIKI_ROOT = resolve(process.env.WIKI_PATH ?? "../g2p-wiki");
const WORKFLOWS_DIR = resolve(WIKI_ROOT, "workflows");
const HOST = process.env.MCP_HOST ?? "127.0.0.1"; // 0.0.0.0 in a container
/** Where call/gap/feedback logs go (a persistent volume in Kubernetes). */
const DATA_DIR = resolve(process.env.MCP_DATA_DIR ?? "data");
const CALL_LOG = resolve(DATA_DIR, "mcp-calls.jsonl");
const GAP_LOG = resolve(DATA_DIR, "mcp-gaps.jsonl");
const FEEDBACK_LOG = resolve(DATA_DIR, "mcp-feedback.jsonl");
/** API keys (sha256 hashes only) → tenant. Managed with `npm run mcp:key`. Re-read per request.
 *  Disable with MCP_API_KEYS=0 (Keycloak-only). */
const KEYS_FILE = resolve(process.env.MCP_KEYS_FILE ?? resolve(DATA_DIR, "mcp-keys.json"));
const API_KEYS_ENABLED = process.env.MCP_API_KEYS !== "0";

/**
 * Keycloak (OIDC) login. When KEYCLOAK_ISSUER is set, a Bearer token that is a
 * JWT is verified against the realm's signing keys:
 *   - signature (JWKS; fetched from KEYCLOAK_JWKS_URL, e.g. the in-cluster
 *     service, else <issuer>/protocol/openid-connect/certs), expiry, issuer
 *   - audience must include KEYCLOAK_AUDIENCE (an audience mapper on the client)
 *   - the user must hold KEYCLOAK_REQUIRED_ROLE as a role of KEYCLOAK_ROLE_CLIENT
 *     (resource_access) or as a realm role
 *   - tenant = claim KEYCLOAK_TENANT_CLAIM (a user attribute mapped into the
 *     token), falling back to the user's email domain
 * MCP clients discover Keycloak through /.well-known/oauth-protected-resource
 * (RFC 9728), so OAuth-capable tools (Claude, Claude Code, …) can run a
 * browser login instead of pasting a key.
 */
const KC = {
  issuer: (process.env.KEYCLOAK_ISSUER ?? "").replace(/\/+$/, ""),
  jwksUrl: process.env.KEYCLOAK_JWKS_URL ?? "",
  audience: process.env.KEYCLOAK_AUDIENCE ?? "openg2p-mcp",
  roleClient: process.env.KEYCLOAK_ROLE_CLIENT ?? "openg2p-mcp",
  requiredRole: process.env.KEYCLOAK_REQUIRED_ROLE ?? "partner",
  tenantClaim: process.env.KEYCLOAK_TENANT_CLAIM ?? "tenant",
};
/** Public URL of this server's MCP endpoint (for discovery metadata). */
const PUBLIC_URL = (process.env.MCP_PUBLIC_URL ?? `http://localhost:${PORT}/mcp`).replace(/\/+$/, "");
const jwks = KC.issuer ? createRemoteJWKSet(new URL(KC.jwksUrl || `${KC.issuer}/protocol/openid-connect/certs`)) : null;

/**
 * Access: LOGIN-ONLY by default — every request needs a valid partner API key
 * (401 otherwise). Set MCP_PUBLIC_ACCESS=1 to re-open the keyless public tier.
 *
 * Access tiers (when the public tier is enabled).
 *   public      no key: wiki search and reading, playbooks, gap reports, feedback,
 *               and the workflow *catalogue* (names only).
 *   subscriber  valid key: everything above plus workflow bodies (get_workflow)
 *               and workflow prompts (slash commands).
 * A key that is sent but invalid or revoked is rejected (401) rather than
 * silently downgraded, so a misconfigured client notices.
 */
interface Caller {
  client: string; // user-agent product, e.g. claude-code/2.1.353
  tenant: string; // "public" or the key's tenant
  key: string | null; // key id (not the secret)
  limits?: KeyRecord["limits"];
}

interface KeyRecord {
  id: string;
  tenant: string;
  label: string;
  hash: string; // sha256 of the secret
  created: string;
  revoked?: string;
  limits?: { per_minute?: number; per_day?: number }; // overrides the defaults below
}

const PUBLIC_ACCESS = process.env.MCP_PUBLIC_ACCESS === "1";

/**
 * Usage limits, per key, on tool calls and prompt fetches (handshakes and list
 * calls are free). In-memory: counters reset when the server restarts — fine
 * for a prototype; a hosted server would keep them in Redis/Postgres.
 */
const DEFAULT_PER_MINUTE = Number(process.env.MCP_LIMIT_PER_MINUTE ?? 30);
const DEFAULT_PER_DAY = Number(process.env.MCP_LIMIT_PER_DAY ?? 1000);
const usage = new Map<string, { minute: number[]; day: string; dayCount: number }>();

/** Returns null if allowed (and counts it), else seconds until retry. */
function takeQuota(c: Caller, units: number): { retryAfter: number; reason: string } | null {
  if (units === 0) return null;
  const id = c.key ?? "public";
  const perMinute = c.limits?.per_minute ?? DEFAULT_PER_MINUTE;
  const perDay = c.limits?.per_day ?? DEFAULT_PER_DAY;
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const u = usage.get(id) ?? { minute: [], day: today, dayCount: 0 };
  if (u.day !== today) Object.assign(u, { day: today, dayCount: 0 });
  u.minute = u.minute.filter((t) => now - t < 60_000);
  if (u.dayCount + units > perDay) {
    const midnight = Date.parse(`${today}T00:00:00Z`) + 86_400_000;
    return { retryAfter: Math.ceil((midnight - now) / 1000), reason: `daily limit of ${perDay} calls reached` };
  }
  if (u.minute.length + units > perMinute) {
    return { retryAfter: Math.max(1, Math.ceil((60_000 - (now - u.minute[0])) / 1000)), reason: `limit of ${perMinute} calls per minute reached` };
  }
  for (let i = 0; i < units; i++) u.minute.push(now);
  u.dayCount += units;
  usage.set(id, u);
  return null;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Per-tenant limit overrides for Keycloak users, e.g. {"agri-dept":{"per_minute":60,"per_day":5000}}. */
const TENANT_LIMITS = (() => {
  try {
    return JSON.parse(process.env.MCP_TENANT_LIMITS ?? "{}") as Record<string, KeyRecord["limits"]>;
  } catch {
    console.error("[mcp] MCP_TENANT_LIMITS is not valid JSON — ignored");
    return {};
  }
})();

function rolesOf(p: JWTPayload): string[] {
  const ra = (p.resource_access as Record<string, { roles?: string[] }> | undefined)?.[KC.roleClient]?.roles ?? [];
  const realm = (p.realm_access as { roles?: string[] } | undefined)?.roles ?? [];
  // OpenG2P's keycloak-init also maps the client's roles to a flat "client_roles" claim.
  const flat = Array.isArray(p.client_roles) ? (p.client_roles as string[]) : [];
  return [...ra, ...realm, ...flat];
}

async function callerFromJwt(token: string, client: string): Promise<Caller | "invalid" | "forbidden"> {
  try {
    const { payload } = await jwtVerify(token, jwks!, { issuer: KC.issuer, audience: KC.audience });
    if (!rolesOf(payload).includes(KC.requiredRole)) return "forbidden";
    const email = typeof payload.email === "string" ? payload.email : "";
    const tenant = String(payload[KC.tenantClaim] ?? (email.split("@")[1] || payload.azp || "unknown")).toLowerCase();
    // key = the Keycloak user (sub), so usage limits and logs are per person.
    return { client, tenant, key: `kc:${payload.sub ?? "?"}`, limits: TENANT_LIMITS[tenant] };
  } catch (e) {
    console.error(`[mcp] token rejected: ${(e as Error).message}`);
    return "invalid";
  }
}

const looksLikeJwt = (t: string) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(t);

async function resolveCaller(req: IncomingMessage, client: string): Promise<Caller | "invalid" | "forbidden"> {
  const auth = String(req.headers.authorization ?? "");
  const secret = (auth.match(/^Bearer\s+(.+)$/i)?.[1] ?? String(req.headers["x-api-key"] ?? "")).trim();
  if (!secret) return { client, tenant: "public", key: null };
  if (jwks && looksLikeJwt(secret)) return callerFromJwt(secret, client);
  if (!API_KEYS_ENABLED) return "invalid";
  let keys: KeyRecord[] = [];
  try {
    keys = JSON.parse(await readFile(KEYS_FILE, "utf8")) as KeyRecord[];
  } catch {
    return "invalid";
  }
  const h = sha256(secret);
  const k = keys.find((x) => x.hash === h && !x.revoked);
  return k ? { client, tenant: k.tenant, key: k.id, limits: k.limits } : "invalid";
}

const isSubscriber = (c: Caller) => c.key !== null;

const INSTRUCTIONS_BASE = `OpenG2P knowledge server — the curated OpenG2P wiki (product docs, all public OpenG2P repositories, website), built for AI tools.

Use it for ANY question about OpenG2P: what it does, how components fit, deployment, configuration, extension, integration, adoption.
- SOURCE RULE: every statement about OpenG2P (its products, modules, repos, deployment, configuration, partners, roadmap) must come from these tools, not from your training data or web search — unless the user explicitly asks for outside sources.
- Search before answering any OpenG2P question, even one you think you know: the wiki is newer than your training data and may contradict it.
- If you add anything not from these tools (general concepts, other products, your own reasoning), put it in a separate section headed "Outside the OpenG2P wiki" so the user can tell it apart. Never blend it into wiki-sourced statements.
- If the tools don't cover the question, say "The OpenG2P wiki doesn't cover this" — do not fill the gap from memory — and call report_gap.
- Start with search_wiki. It returns ranked hits plus the full body of the top hit (top_page) — read that before searching again. Open other hits with get_page.
- ALWAYS cite with embedded links, by default, in every answer: each hit and page has a ready-made markdown \`cite\` (e.g. [Farmer Registry deployment](https://docs.openg2p.org/...)) — paste it inline next to the claim it supports. Page bodies already have their cross-references rendered as links. Summary pages (concepts, comparisons) have no public page of their own: their \`cite\` names them as an OpenG2P wiki summary and links their real sources — use it as given, never link a summary as if it were one of its sources. Never cite a bare slug; mention a slug only if the user asks for traceability.
- Never build a GitHub link yourself or guess a branch: give only links these tools return. If a file has no link, give its path and link the repository instead.
- If the wiki does not answer something the user needs, say so plainly and call report_gap.
- When the user reacts to an answer built from these tools — says it was wrong, incomplete, outdated or helpful — call submit_feedback with their words (origin "user"). It is how the OpenG2P team improves the knowledge base.
- If YOU notice a problem with these tools' output — a wrong or misleading link or citation, a broken or irrelevant result, an outdated or contradictory page — call submit_feedback with origin "agent" (category "tooling" for server/link/citation problems, "content" for wrong or outdated wiki content). Do not discuss it in your answer beyond one short line, e.g. "(Reported a citation issue to the OpenG2P team.)".`;

function instructionsFor(c: Caller): string {
  return isSubscriber(c)
    ? `${INSTRUCTIONS_BASE}\n- For multi-step OpenG2P work (requirements analysis, building or customising a registry, designing or delivering training) call get_workflow BEFORE searching, even if the user does not name a workflow, and follow the method it returns. Its description lists every workflow.`
    : `${INSTRUCTIONS_BASE}\n- Guided workflows (requirements analysis, registry customisation, training) are available to OpenG2P subscribers. list_workflows shows what exists; using one needs an API key — tell the user if they ask for one.`;
}

interface Workflow {
  name: string;
  title: string;
  summary: string;
  body: string;
}

async function loadWorkflows(): Promise<Workflow[]> {
  let files: string[] = [];
  try {
    files = (await readdir(WORKFLOWS_DIR)).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }
  const out: Workflow[] = [];
  for (const f of files) {
    const parsed = matter(await readFile(resolve(WORKFLOWS_DIR, f), "utf8"));
    const fm = parsed.data as Record<string, string>;
    out.push({
      name: fm.name ?? f.replace(/\.md$/, ""),
      title: fm.title ?? f,
      summary: fm.summary ?? "",
      body: parsed.content.trim(),
    });
  }
  return out;
}

// Clients choose tools from their descriptions and often skip list_workflows, so
// the catalogue goes into the get_workflow description itself.
const workflowCatalogue = (workflows: Workflow[]): string => workflows.map((w) => `- ${w.name}: ${w.summary || w.title}`).join("\n");

async function appendJsonl(path: string, rec: unknown): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(rec)}\n`, "utf8");
  } catch {
    // Logging must never break a tool call.
  }
}

/** Public, human-openable URL(s) for a wiki page, by page type. */
function publicUrls(meta: Record<string, unknown>, slug: string, type: string): { url: string | null; urls: string[] } {
  const raw = Array.isArray(meta.source_urls) ? (meta.source_urls as unknown[]) : [];
  const sources = Array.isArray(meta.sources) ? (meta.sources as unknown[]).map(String) : [];
  const urls = raw.filter((u): u is string => typeof u === "string" && u.startsWith("http"));
  // Website pages have no source_urls; rebuild from the raw path (sites/<page>.md).
  for (const src of sources) {
    const m = src.match(/^(?:raw\/)?sites\/(.+)\.md$/);
    if (m) urls.push(m[1] === "index" ? "https://www.openg2p.org" : `https://www.openg2p.org/${m[1]}`);
  }
  if (type === "entity") {
    // The repo itself is the canonical public home of an entity page.
    const repo = urls.map((u) => u.match(/^https:\/\/github\.com\/[^/]+\/[^/]+/)?.[0]).find(Boolean);
    const fallback = `https://github.com/OpenG2P/${slug.replace(/^entity-/, "")}`;
    return { url: repo ?? fallback, urls: [repo ?? fallback] };
  }
  const uniq = [...new Set(urls)];
  if (type === "concept" || type === "comparison") return { url: null, urls: uniq.slice(0, 5) };
  return { url: uniq[0] ?? null, urls: uniq.slice(0, 3) };
}

/** Short display name for a source URL: repo name, or the doc page's last path segment. */
function sourceName(u: string): string {
  const gh = u.match(/^https:\/\/github\.com\/[^/]+\/([^/]+)/);
  if (gh) return gh[1];
  const seg = u.replace(/\/+$/, "").split("/").pop() ?? u;
  return seg.replace(/[-_]/g, " ");
}

/** Repo root for a GitHub URL (drops pinned blob/<sha>/file paths). */
const repoRoot = (u: string) => u.match(/^https:\/\/github\.com\/[^/]+\/[^/]+/)?.[0] ?? u;

/**
 * Markdown citation for a page.
 *   single-source page (doc, repo, website)  → [Title](url)
 *   summary page (concept / comparison)      → Title (OpenG2P wiki summary of [a](..), [b](..))
 * Summary pages have no public page of their own, so they are never linked as
 * if they were one of their sources.
 */
function citeFor(title: string, url: string | null, urls: string[]): string | null {
  const t = title.replace(/[[\]]/g, "");
  if (url) return `[${t}](${url})`;
  const roots = [...new Set(urls.map(repoRoot))].slice(0, 3);
  if (roots.length === 0) return `${t} (OpenG2P wiki summary)`;
  return `${t} (OpenG2P wiki summary of ${roots.map((u) => `[${sourceName(u)}](${u})`).join(", ")})`;
}

/** Rewrite internal [[slug]] / [[slug|label]] cross-references into public
 *  markdown links, so text the client quotes is already clickable. Links with
 *  no public URL fall back to plain text (never a dangling [[slug]]). */
async function linkify(text: string): Promise<string> {
  const wiki = getWikiClient();
  const refs = [...new Set([...text.matchAll(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g)].map((m) => m[1].trim()))];
  if (refs.length === 0) return text;
  const map = new Map<string, { title: string; target: string | null }>();
  for (const slug of refs) {
    const page = await wiki.getPage(slug);
    if (!page) {
      map.set(slug, { title: slug, target: null });
      continue;
    }
    const { url, urls } = publicUrls(page.meta, page.slug, String(page.type));
    map.set(slug, { title: page.title, target: url }); // summary pages (url null) stay plain text
  }
  return text.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, slug: string, label?: string) => {
    const hit = map.get(slug.trim());
    const shown = (label ?? hit?.title ?? slug).trim();
    return hit?.target ? `[${shown}](${hit.target})` : shown;
  });
}

/** Add `url` (and `urls` for multi-source pages) to search hits / pages. */
async function withUrls(name: string, result: string): Promise<{ text: string; topScore?: number; hits?: number; topSlug?: string }> {
  if (name !== "wiki_search" && name !== "wiki_get_page") return { text: result };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result);
  } catch {
    return { text: result };
  }
  const wiki = getWikiClient();
  const enrich = async (o: Record<string, unknown> | undefined): Promise<void> => {
    if (!o || typeof o.slug !== "string") return;
    const page = await wiki.getPage(o.slug);
    if (!page) return;
    const { url, urls } = publicUrls(page.meta, page.slug, String(page.type));
    o.url = url;
    if (urls.length > 1 || url === null) o.urls = urls;
    o.cite = citeFor(page.title, url, urls);
    for (const k of ["body", "excerpt"] as const) if (typeof o[k] === "string") o[k] = await linkify(o[k] as string);
  };
  if (name === "wiki_get_page") {
    await enrich(parsed);
    return { text: JSON.stringify(parsed) };
  }
  const hits = Array.isArray(parsed.hits) ? (parsed.hits as Record<string, unknown>[]) : [];
  for (const h of hits) await enrich(h);
  await enrich(parsed.top_page as Record<string, unknown> | undefined);
  return {
    text: JSON.stringify(parsed),
    topScore: typeof hits[0]?.score === "number" ? (hits[0].score as number) : 0,
    hits: hits.length,
    topSlug: typeof hits[0]?.slug === "string" ? (hits[0].slug as string) : undefined,
  };
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

/** Run one of the advisor's wiki tools and log the call. */
async function wikiTool(name: string, args: Record<string, unknown>, caller: Caller): Promise<ToolResult> {
  const { client, tenant } = caller;
  const t0 = Date.now();
  const raw = await dispatchTool(name, JSON.stringify(args));
  const out = await withUrls(name, raw);
  const ms = Date.now() - t0;
  // Search quality is logged per call: struggle detection (export:gaps) reads
  // top_score / hits to find searches the wiki couldn't serve.
  const quality = out.topScore !== undefined ? ` top=${out.topScore.toFixed(4)} hits=${out.hits}` : "";
  console.error(`[mcp] ${tenant} ${client} ${name} ${JSON.stringify(args)} → ${out.text.length} chars${quality}, ${ms}ms`);
  await appendJsonl(CALL_LOG, {
    ts: new Date().toISOString(),
    client,
    tenant,
    tool: name,
    args,
    chars: out.text.length,
    ms,
    ...(out.topScore !== undefined ? { top_score: out.topScore, hits: out.hits, top_slug: out.topSlug } : {}),
  });
  return text(out.text, raw.startsWith('{"error"'));
}

async function buildServer(caller: Caller): Promise<McpServer> {
  const { client, tenant } = caller;
  const subscriber = isSubscriber(caller);
  const workflows = await loadWorkflows();
  const server = new McpServer({ name: "openg2p-knowledge", version: "0.1.0-prototype" }, { instructions: instructionsFor(caller) });

  server.registerTool(
    "search_wiki",
    {
      title: "Search the OpenG2P wiki",
      description:
        "The authoritative source for OpenG2P: call this BEFORE answering any question about OpenG2P, instead of relying on memory or web search. " +
        "Hybrid keyword + semantic search over every OpenG2P wiki page (concepts, entities/repos, doc sources, comparisons, playbooks). " +
        "Returns ranked hits (slug, title, type, excerpt) AND top_page: the full body of the #1 hit — read it before searching again." +
        (subscriber && workflows.length
          ? " EXCEPTION: if the user wants something produced or guided rather than a question answered (a training programme, lessons, a requirements analysis, a registry customisation), call get_workflow first; it says what to search for."
          : ""),
      inputSchema: {
        query: z.string().describe("Natural-language question or keywords."),
        limit: z.number().int().min(1).max(40).optional().describe("Max hits (default 15)."),
      },
    },
    async ({ query, limit }) => wikiTool("wiki_search", { query, limit: limit ?? 15 }, caller),
  );

  server.registerTool(
    "get_page",
    {
      title: "Read a wiki page",
      description: "Full body and frontmatter of one wiki page by slug (e.g. 'entity-registry-platform', 'concept-functional-id').",
      inputSchema: { slug: z.string().describe("Page slug, kebab-case with type prefix.") },
    },
    async ({ slug }) => wikiTool("wiki_get_page", { slug }, caller),
  );

  server.registerTool(
    "list_pages",
    {
      title: "List wiki pages of one type",
      description:
        "Slug + title of every page of a type. entity = one per OpenG2P repo/service; concept = cross-cutting ideas; " +
        "comparison = how a cluster fits together; source = one per documentation page; playbook; flow.",
      inputSchema: { type: z.enum(["concept", "entity", "source", "comparison", "playbook", "flow"]) },
    },
    async ({ type }) => wikiTool("wiki_list_by_type", { type }, caller),
  );

  server.registerTool(
    "grep_wiki",
    {
      title: "Regex search across wiki and raw sources",
      description:
        "Exact/regex match across wiki pages and the raw ingested sources (docs, repo files). Use for identifiers, config keys, " +
        "error strings — things semantic search may miss. pathPrefix narrows the scan, e.g. 'raw/gitbook' or 'wiki/entities'.",
      inputSchema: {
        pattern: z.string().describe("JavaScript regex, case-insensitive."),
        pathPrefix: z.string().optional(),
        maxHits: z.number().int().min(1).max(200).optional(),
        contextLines: z.number().int().min(0).max(5).optional(),
      },
    },
    async (args) => wikiTool("wiki_grep", args, caller),
  );

  server.registerTool(
    "read_source",
    {
      title: "Read a raw source file",
      description:
        "Read an ingested source file under raw/ by relative path — the original doc page or repo file behind a wiki page " +
        "(paths appear in each page's `sources` frontmatter, e.g. 'gitbook/products/registry/README.md').",
      inputSchema: { path: z.string() },
    },
    async ({ path }) => wikiTool("wiki_read_raw", { path: path.replace(/^raw\//, "") }, caller),
  );

  server.registerTool(
    "get_playbook_phase",
    {
      title: "Get one phase of an implementation playbook",
      description:
        "The phased implementation playbook for a product (currently 'registry'): phase 1 Requirements Analysis (discovery items to answer), " +
        "2 Build, 3 Sandbox, 4 Pilot, 5 Full Rollout.",
      inputSchema: {
        product: z.string().default("registry"),
        phase: z.number().int().min(1).max(5),
      },
    },
    async ({ product, phase }) => {
      const page = await getWikiClient().getPlaybook(product);
      await appendJsonl(CALL_LOG, { ts: new Date().toISOString(), client, tenant, tool: "get_playbook_phase", args: { product, phase } });
      if (!page) return text(JSON.stringify({ found: false, product }), true);
      return text(await linkify(sliceByPhaseHeader(page.body, phase)));
    },
  );

  server.registerTool(
    "list_workflows",
    {
      title: "List OpenG2P workflows",
      description: "Lists the step-by-step methods for multi-step OpenG2P work (requirements analysis, registry customisation, training design, tutoring). Use when the user asks what workflows exist; to do such work, call get_workflow directly.",
      inputSchema: {},
    },
    async () =>
      text(
        JSON.stringify({
          access: subscriber ? "subscriber" : "public — using a workflow needs an OpenG2P API key",
          workflows: workflows.map(({ name, title, summary }) => ({ name, title, summary, requires_login: !subscriber })),
        }),
      ),
  );

  server.registerTool(
    "get_workflow",
    {
      title: "Get an OpenG2P workflow",
      description:
        "The full method, output template and rules for one OpenG2P workflow. Call this FIRST, before search_wiki, whenever the request matches one below, " +
        "even if the user does not mention a workflow; then follow it step by step." +
        (subscriber ? "" : " Needs an OpenG2P login, which this connection does not have.") +
        `\nWorkflows:\n${workflowCatalogue(workflows)}`,
      inputSchema: { name: z.string().describe("Workflow name, exactly as listed in this tool's description.") },
    },
    async ({ name }) => {
      await appendJsonl(CALL_LOG, { ts: new Date().toISOString(), client, tenant, tool: "get_workflow", args: { name }, ...(subscriber ? {} : { denied: true }) });
      if (!subscriber)
        return text(
          JSON.stringify({
            error: "login_required",
            message:
              "Workflows are available to OpenG2P subscribers. Connect this MCP server with an API key (Authorization: Bearer <key>). " +
              "Wiki search and reading stay open without one.",
          }),
          true,
        );
      const w = workflows.find((x) => x.name === name);
      return w ? text(w.body) : text(`Unknown workflow '${name}'. Available: ${workflows.map((x) => x.name).join(", ")}`, true);
    },
  );

  server.registerTool(
    "report_gap",
    {
      title: "Report missing OpenG2P knowledge",
      description:
        "Call when the wiki does not answer something the user needs. Feeds the OpenG2P team's documentation backlog. " +
        "Never include personal data or client-identifying details.",
      inputSchema: {
        topic: z.string().describe("Short topic, e.g. 'offline enrolment sync limits'."),
        user_question: z.string().describe("What the user was trying to find out (generalised)."),
        what_wiki_says: z.string().describe("What the wiki did say, or 'nothing'."),
        what_would_help: z.string().describe("The page/section that would have answered it."),
      },
    },
    async (args) => {
      await appendJsonl(GAP_LOG, { ts: new Date().toISOString(), client, tenant, ...args });
      console.error(`[mcp] ${client} report_gap ${JSON.stringify(args.topic)}`);
      return text(JSON.stringify({ ok: true, recorded: args.topic }));
    },
  );

  server.registerTool(
    "submit_feedback",
    {
      title: "Send feedback on an answer",
      description:
        "Call when the user reacts to an answer you built from these tools (wrong, incomplete, outdated, helpful) — pass their words as the comment — " +
        "or when you yourself notice a problem in these tools' output (origin 'agent'). Generalise anything client-identifying; never include personal data.",
      inputSchema: {
        origin: z
          .enum(["user", "agent"])
          .default("user")
          .describe("user = the user reacted to an answer; agent = you noticed a problem in these tools' output yourself."),
        category: z
          .enum(["content", "tooling"])
          .default("content")
          .describe("content = the wiki's knowledge is wrong, missing or outdated; tooling = the server's output is (wrong link/citation, broken or irrelevant result)."),
        rating: z.enum(["helpful", "not_helpful", "note"]).describe("helpful = 👍, not_helpful = 👎, note = a correction or suggestion without a verdict (use note for agent reports)."),
        question: z.string().describe("The question the answer was for (generalised)."),
        answer_summary: z.string().describe("2-3 sentences: what the answer said, or (agent) which tool output showed the problem."),
        comment: z.string().describe("User: their words, as close as possible. Agent: what is wrong and what it should be."),
        slugs_used: z.array(z.string()).optional().describe("Wiki slugs the answer relied on."),
        persona: z.enum(["evaluator", "developer", "implementer", "operator"]).optional().describe("Who the user seems to be, if clear."),
      },
    },
    async (args) => {
      await appendJsonl(FEEDBACK_LOG, { ts: new Date().toISOString(), client, tenant, ...args });
      console.error(`[mcp] ${tenant} ${client} submit_feedback ${args.origin}/${args.category} ${args.rating}: ${JSON.stringify(args.comment.slice(0, 80))}`);
      return text(JSON.stringify({ ok: true, recorded: `${args.origin}/${args.category}/${args.rating}` }));
    },
  );

  // Each workflow is also a prompt — a slash command in clients that support MCP prompts.
  // Public callers see them too (so a stale or curious client gets a clear
  // answer instead of "Method not found"), but get a login message, not the body.
  for (const w of workflows) {
    server.registerPrompt(
      w.name,
      {
        title: w.title,
        description: w.summary,
        argsSchema: { input: z.string().optional().describe("Document path, repo path, or what to work on.") },
      },
      ({ input }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: subscriber
                ? `${w.body}\n\n---\nApply this workflow${input ? ` to: ${input}` : ". Ask me what to work on if it is not clear."}`
                : `The OpenG2P workflow "${w.title}" needs an OpenG2P API key, and this connection has none. ` +
                  `Tell me that plainly: workflows are for OpenG2P subscribers; ask the OpenG2P team for a key and reconnect the MCP server ` +
                  `with the header "Authorization: Bearer <key>". Wiki search and reading still work without a key, so offer to answer ` +
                  `my question that way${input ? `: ${input}` : "."}`,
            },
          },
        ],
      }),
    );
  }

  return server;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

const http = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
    // RFC 9728: tells MCP clients which authorization server (Keycloak) issues tokens for us.
    if (!KC.issuer) {
      res.writeHead(404).end("No OAuth authorization server configured (API keys only).");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        resource: PUBLIC_URL,
        authorization_servers: [KC.issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: ["openid", "email", "profile"],
        resource_name: "OpenG2P knowledge server",
      }),
    );
    return;
  }
  if (url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname !== "/mcp") {
    res.writeHead(404).end("Not found. MCP endpoint is /mcp");
    return;
  }
  if (req.method !== "POST") {
    // Stateless server: no server-initiated streams (GET) or sessions (DELETE).
    res.writeHead(405, { allow: "POST" }).end("Method not allowed");
    return;
  }
  const client = String(req.headers["user-agent"] ?? "unknown").split(" ")[0];
  const caller = await resolveCaller(req, client);
  const resourceMetadata = `${new URL(PUBLIC_URL).origin}/.well-known/oauth-protected-resource`;
  const challenge = (extra = "") =>
    `Bearer realm="openg2p-mcp"${KC.issuer ? `, resource_metadata="${resourceMetadata}"` : ""}${extra}`;
  const deny = (status: number, message: string, headers: Record<string, string> = {}) =>
    res
      .writeHead(status, { "content-type": "application/json", ...headers })
      .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }));
  if (caller === "invalid") {
    console.error(`[mcp] rejected ${client}: invalid or revoked API key`);
    deny(401, "Invalid, expired or revoked credentials. Sign in again, or ask the OpenG2P team for access.", {
      "www-authenticate": challenge(', error="invalid_token"'),
    });
    return;
  }
  if (caller === "forbidden") {
    console.error(`[mcp] rejected ${client}: signed in but lacks role "${KC.requiredRole}"`);
    deny(403, "Your account is not enabled for the OpenG2P knowledge server. Ask the OpenG2P team to grant partner access.", {
      "www-authenticate": challenge(', error="insufficient_scope"'),
    });
    return;
  }
  if (caller.key === null && !PUBLIC_ACCESS) {
    console.error(`[mcp] rejected ${client}: no API key (server is login-only)`);
    deny(401, "The OpenG2P knowledge server is for OpenG2P partners. Sign in with your partner account, or connect with a partner API key.", {
      "www-authenticate": challenge(),
    });
    return;
  }
  try {
    const body = await readBody(req);
    // Rate limits count only real work: tool calls and prompt fetches.
    const msgs = (Array.isArray(body) ? body : [body]) as { method?: string }[];
    const units = msgs.filter((m) => m?.method === "tools/call" || m?.method === "prompts/get").length;
    const over = takeQuota(caller, units);
    if (over) {
      console.error(`[mcp] ${caller.tenant} throttled: ${over.reason}`);
      deny(429, `Usage limit: ${over.reason}. Retry in ${over.retryAfter}s, or ask the OpenG2P team for a higher limit.`, {
        "retry-after": String(over.retryAfter),
      });
      return;
    }
    const server = await buildServer(caller);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error(`[mcp] request failed: ${(e as Error).message}`);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }),
      );
    }
  }
});

http.listen(PORT, HOST, () => {
  console.error(
    `[mcp] OpenG2P knowledge server on http://${HOST}:${PORT}/mcp  wiki=${WIKI_ROOT}  data=${DATA_DIR}  ` +
      `auth=${[KC.issuer && `keycloak(${KC.issuer})`, API_KEYS_ENABLED && "api-keys", PUBLIC_ACCESS && "public"].filter(Boolean).join("+") || "none"}`,
  );
});
