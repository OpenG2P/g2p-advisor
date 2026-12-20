/**
 * export:gaps — turn real-usage signals into GapRecords for the wiki's triage.
 *
 *   npm run export:gaps            # writes data/field-gaps/field-gaps.json
 *   npm run export:gaps -- --dry   # print what would be written
 *
 * Inputs (each optional; missing ones are skipped with a note):
 *   1. Advisor chat/project feedback   Postgres answer_feedback: 👎 or a note, status=open
 *   2. MCP submit_feedback             data/mcp-feedback.jsonl: not_helpful or note,
 *                                      category "content" (origin user or agent)
 *   3. MCP report_gap                  data/mcp-gaps.jsonl
 *   4. MCP search struggles            data/mcp-calls.jsonl: weak searches and
 *                                      chains of rephrased searches
 *
 * Feedback with category "tooling" (wrong citation, broken link, irrelevant
 * result — problems in the MCP server's own output) is NOT a wiki gap: it is
 * written to data/mcp-tooling-issues.md for the server's maintainers instead.
 *
 * Output is read by `npm run elicit:triage` in g2p-wiki (alongside the persona
 * gaps), which routes each record to source-fix / synthesis-fix / lesson /
 * not-a-gap. Record ids are stable hashes of the question, so re-running is
 * idempotent and triage decisions made earlier are preserved.
 *
 * PRIVACY: free text from real users can carry client details. Everything is
 * passed through scrub() (emails, phone numbers, long digit IDs, URLs with
 * query strings). That is a floor, not a guarantee — names and organisations
 * are not detected. Review the output before it leaves the machine.
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Pool } from "pg";
import { type GapRecord, type GapSource, type Persona, type RetrievalHit, gapPriority } from "../src/lib/gap/gapRecord";

const OUT = resolve("data/field-gaps/field-gaps.json");
const MCP_CALLS = resolve("data/mcp-calls.jsonl");
const MCP_GAPS = resolve("data/mcp-gaps.jsonl");
const MCP_FEEDBACK = resolve("data/mcp-feedback.jsonl");
const TOOLING_OUT = resolve("data/mcp-tooling-issues.md");

/** A search whose best hit scores below this was not served by keyword search
 *  at all (fused rank score; ~0.033 = both retrievers agree on #1, ~0.016-0.02
 *  = semantic-only). Tuned on the 2026-12-20 wiki; revisit if retrieval changes. */
const WEAK_TOP_SCORE = Number(process.env.STRUGGLE_WEAK_SCORE ?? 0.025);
/** Rephrase chain: ≥ N searches by one client, each ≤ GAP_MS after the last,
 *  with overlapping wording (Jaccard ≥ SIMILAR). Workflow runs fire many
 *  unrelated searches, so similarity — not count — is the struggle signal. */
const CHAIN_MIN = Number(process.env.STRUGGLE_CHAIN_MIN ?? 3);
const CHAIN_GAP_MS = 3 * 60 * 1000;
const SIMILAR = 0.3;

// ── helpers ────────────────────────────────────────────────────────────────

function scrub(s: string): string {
  return s
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/https?:\/\/\S+\?\S+/g, "[url]")
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[number]");
}

const norm = (q: string) => q.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
const tokens = (q: string) => new Set(norm(q).split(" ").filter((t) => t.length > 2));
function jaccard(a: Set<string>, b: Set<string>): number {
  const inter = [...a].filter((x) => b.has(x)).length;
  return inter / Math.max(1, a.size + b.size - inter);
}
const idFor = (source: GapSource, key: string) => `${source}-${createHash("sha1").update(norm(key)).digest("hex").slice(0, 10)}`;
const today = () => new Date().toISOString().slice(0, 10);

async function readJsonl<T>(path: string): Promise<T[] | null> {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as T];
        } catch {
          return [];
        }
      });
  } catch {
    return null;
  }
}

function record(p: {
  source: GapSource;
  key: string;
  title: string;
  question: string;
  surfaced: string;
  persona?: Persona | null;
  answer?: string;
  trace?: RetrievalHit[];
  candidates?: string[];
  model?: string | null;
  weight: number;
  deficit: number;
  thumbsDown?: number;
  thumbsUp?: number;
  criticReason?: string;
}): GapRecord {
  const demand = { count: 1, thumbs_up: p.thumbsUp ?? 0, thumbs_down: p.thumbsDown ?? 0 };
  return {
    id: idFor(p.source, p.key),
    title: scrub(p.title).slice(0, 200),
    question: scrub(p.question).slice(0, 1000),
    source: p.source,
    persona: p.persona ?? null,
    surfaced: p.surfaced,
    demand,
    retrieval_trace: p.trace ?? [],
    answer_excerpt: scrub(p.answer ?? "").slice(0, 800),
    critic: p.criticReason ? { verdict: p.deficit >= 3 ? "failed" : "partial", reason: scrub(p.criticReason).slice(0, 600) } : null,
    model: p.model ?? null,
    candidate_pages: p.candidates ?? [],
    sink: null,
    target: null,
    priority: gapPriority(p.weight, p.deficit, demand),
    status: "open",
    jira: null,
    resolved_by: null,
  };
}

// ── 1. advisor chat / project feedback (Postgres) ────────────────────────────

interface FeedbackRow {
  id: string;
  mode: string;
  question: string;
  answer: string;
  rating: number | null;
  note: string | null;
  persona: string | null;
  model: string | null;
  retrieval_trace: RetrievalHit[];
  created_at: Date;
}

async function fromAdvisorFeedback(): Promise<{ gaps: GapRecord[]; note: string }> {
  if (!process.env.DATABASE_URL) return { gaps: [], note: "skipped (DATABASE_URL not set)" };
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 4000 });
  try {
    const rows = (
      await pool.query<FeedbackRow>(
        `SELECT id, mode, question, answer, rating, note, persona, model, retrieval_trace, created_at
           FROM answer_feedback
          WHERE status = 'open' AND (rating = -1 OR COALESCE(TRIM(note), '') <> '')
          ORDER BY created_at`,
      )
    ).rows;
    const gaps = rows.map((r) => {
      const negative = r.rating === -1;
      const trace = Array.isArray(r.retrieval_trace) ? r.retrieval_trace : [];
      return record({
        source: "feedback",
        key: `advisor-${r.id}`,
        title: r.note?.trim() || `Advisor ${r.mode} answer rated not helpful`,
        question: r.question,
        surfaced: `${r.created_at.toISOString().slice(0, 10)}, advisor ${r.mode} feedback (${negative ? "👎" : "note"})`,
        persona: (r.persona as Persona) ?? null,
        answer: r.answer,
        trace,
        candidates: trace.filter((h) => h.fetched).map((h) => h.slug),
        model: r.model,
        weight: 4,
        deficit: negative ? 3 : 1,
        thumbsDown: negative ? 1 : 0,
        criticReason: r.note ?? undefined,
      });
    });
    return { gaps, note: `${rows.length} open 👎/notes` };
  } catch (e) {
    return { gaps: [], note: `skipped (${(e as Error).message.split("\n")[0]})` };
  } finally {
    await pool.end().catch(() => {});
  }
}

// ── 2. MCP submit_feedback ──────────────────────────────────────────────────

interface McpFeedback {
  ts: string;
  client: string;
  tenant?: string;
  origin?: "user" | "agent"; // absent on entries logged before the field existed → user
  category?: "content" | "tooling"; // absent → content
  rating: "helpful" | "not_helpful" | "note";
  question: string;
  answer_summary: string;
  comment: string;
  slugs_used?: string[];
  persona?: Persona;
}

async function fromMcpFeedback(): Promise<{ gaps: GapRecord[]; note: string }> {
  const rows = await readJsonl<McpFeedback>(MCP_FEEDBACK);
  if (!rows) return { gaps: [], note: "none yet" };
  const content = rows.filter((r) => (r.category ?? "content") === "content");
  const useful = content.filter((r) => r.rating !== "helpful");
  const gaps = useful.map((r) =>
    record({
      source: "feedback",
      key: `mcp-${r.ts}-${r.question}`,
      title: r.comment,
      question: r.question,
      surfaced: `${r.ts.slice(0, 10)}, MCP ${r.origin ?? "user"} feedback via ${r.client} (${r.rating === "not_helpful" ? "👎" : "note"})`,
      persona: r.persona ?? null,
      answer: r.answer_summary,
      trace: (r.slugs_used ?? []).map((slug) => ({ slug, score: 0, fetched: true })),
      candidates: r.slugs_used ?? [],
      model: r.client,
      weight: 4,
      deficit: r.rating === "not_helpful" ? 3 : 1,
      thumbsDown: r.rating === "not_helpful" ? 1 : 0,
      criticReason: r.comment,
    }),
  );
  return {
    gaps,
    note: `${content.length} content: ${useful.length} 👎/notes, ${content.length - useful.length} 👍 (${rows.length - content.length} tooling, listed separately)`,
  };
}

/** Tooling feedback → a checklist for the MCP server's maintainers (not triage). */
async function writeToolingIssues(dry: boolean): Promise<string> {
  const rows = ((await readJsonl<McpFeedback>(MCP_FEEDBACK)) ?? []).filter((r) => r.category === "tooling");
  if (rows.length === 0) return "none";
  const lines = [
    "# MCP server — tooling issues",
    "",
    `Generated ${new Date().toISOString().slice(0, 16)}Z by \`npm run export:gaps\` from data/mcp-feedback.jsonl (category = tooling).`,
    "Problems in the server's own output — citations, links, result relevance — not wiki content. Fix in scripts/mcp-server.ts.",
    "",
    ...rows
      .sort((a, b) => b.ts.localeCompare(a.ts))
      .map(
        (r) =>
          `- [ ] **${r.ts.slice(0, 16)}** · ${r.origin ?? "user"} via ${r.client}${r.tenant && r.tenant !== "public" ? ` (${r.tenant})` : ""}\n` +
          `  - **Issue:** ${scrub(r.comment)}\n` +
          `  - **Seen in:** ${scrub(r.answer_summary)}${r.slugs_used?.length ? ` — pages: ${r.slugs_used.join(", ")}` : ""}`,
      ),
    "",
  ];
  if (!dry) await writeFile(TOOLING_OUT, lines.join("\n"), "utf8");
  return `${rows.length} → ${dry ? "(dry run)" : TOOLING_OUT}`;
}

// ── 3. MCP report_gap ───────────────────────────────────────────────────────

interface McpGap {
  ts: string;
  client: string;
  topic: string;
  user_question: string;
  what_wiki_says: string;
  what_would_help: string;
}

async function fromMcpGapReports(): Promise<{ gaps: GapRecord[]; note: string }> {
  const rows = await readJsonl<McpGap>(MCP_GAPS);
  if (!rows) return { gaps: [], note: "none yet" };
  const gaps = rows.map((r) =>
    record({
      source: "agent-report",
      key: r.topic,
      title: r.topic,
      question: r.user_question,
      surfaced: `${r.ts.slice(0, 10)}, report_gap via ${r.client}`,
      answer: `Wiki says: ${r.what_wiki_says}`,
      model: r.client,
      weight: 3,
      deficit: 3,
      criticReason: `Would help: ${r.what_would_help}`,
    }),
  );
  return { gaps, note: `${rows.length} reports` };
}

// ── 4. MCP search struggles ─────────────────────────────────────────────────

interface McpCall {
  ts: string;
  client: string;
  tool: string;
  args: { query?: string };
  top_score?: number;
  hits?: number;
  top_slug?: string;
}

async function fromStruggles(): Promise<{ gaps: GapRecord[]; note: string }> {
  const calls = await readJsonl<McpCall>(MCP_CALLS);
  if (!calls) return { gaps: [], note: "no call log" };
  const searches = calls.filter((c) => c.tool === "wiki_search" && c.args?.query && c.top_score !== undefined);
  const gaps: GapRecord[] = [];

  // (a) single weak searches
  const weak = searches.filter((c) => (c.hits ?? 0) === 0 || (c.top_score ?? 0) < WEAK_TOP_SCORE);
  for (const c of weak) {
    gaps.push(
      record({
        source: "retrieval-struggle",
        key: c.args.query!,
        title: `Weak wiki search: "${c.args.query}"`,
        question: c.args.query!,
        surfaced: `${c.ts.slice(0, 10)}, MCP search via ${c.client} (top score ${(c.top_score ?? 0).toFixed(4)}, ${c.hits ?? 0} hits)`,
        trace: c.top_slug ? [{ slug: c.top_slug, score: c.top_score ?? 0, fetched: false }] : [],
        model: c.client,
        weight: 2,
        deficit: 1,
        criticReason: "No keyword match in the wiki; only semantic neighbours, if anything.",
      }),
    );
  }

  // (b) rephrase chains, per client
  const byClient = new Map<string, McpCall[]>();
  for (const c of searches) byClient.set(c.client, [...(byClient.get(c.client) ?? []), c]);
  let chains = 0;
  for (const list of byClient.values()) {
    list.sort((a, b) => a.ts.localeCompare(b.ts));
    let chain: McpCall[] = [];
    const flush = () => {
      if (chain.length >= CHAIN_MIN) {
        chains++;
        const qs = chain.map((c) => c.args.query!);
        gaps.push(
          record({
            source: "retrieval-struggle",
            key: qs[0],
            title: `Rephrased ${chain.length}× without settling: "${qs[0]}"`,
            question: qs.join(" → "),
            surfaced: `${chain[0].ts.slice(0, 10)}, MCP search chain via ${chain[0].client}`,
            trace: chain.filter((c) => c.top_slug).map((c) => ({ slug: c.top_slug!, score: c.top_score ?? 0, fetched: false })),
            model: chain[0].client,
            weight: 2,
            deficit: 1,
            criticReason: "The tool kept rephrasing the same search — likely the answer is missing or hard to find.",
          }),
        );
      }
    };
    for (const c of list) {
      const prev = chain[chain.length - 1];
      const close = prev && Date.parse(c.ts) - Date.parse(prev.ts) <= CHAIN_GAP_MS;
      const similar = prev && jaccard(tokens(prev.args.query!), tokens(c.args.query!)) >= SIMILAR;
      if (close && similar) chain.push(c);
      else {
        flush();
        chain = [c];
      }
    }
    flush();
  }
  return { gaps, note: `${searches.length} scored searches → ${weak.length} weak, ${chains} rephrase chains` };
}

// ── main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry");
  const parts = {
    "advisor feedback": await fromAdvisorFeedback(),
    "MCP feedback": await fromMcpFeedback(),
    "MCP gap reports": await fromMcpGapReports(),
    "MCP search struggles": await fromStruggles(),
  };
  // Merge duplicates (same id → add up demand, keep the higher priority).
  const merged = new Map<string, GapRecord>();
  for (const { gaps } of Object.values(parts)) {
    for (const g of gaps) {
      const prev = merged.get(g.id);
      if (!prev) merged.set(g.id, g);
      else {
        prev.demand.count += g.demand.count;
        prev.demand.thumbs_down += g.demand.thumbs_down;
        prev.demand.thumbs_up += g.demand.thumbs_up;
        prev.priority = Math.max(prev.priority, g.priority);
      }
    }
  }
  const gaps = [...merged.values()].sort((a, b) => b.priority - a.priority);
  const tooling = await writeToolingIssues(dry);

  for (const [name, { gaps: g, note }] of Object.entries(parts)) console.error(`  ${name.padEnd(22)} ${String(g.length).padStart(3)} gap(s)  — ${note}`);
  console.error(`  ${"TOTAL (deduplicated)".padEnd(22)} ${String(gaps.length).padStart(3)}`);
  console.error(`  ${"tooling issues".padEnd(22)}       — ${tooling}`);

  if (dry) {
    for (const g of gaps) console.log(`${g.priority.toFixed(2).padStart(6)}  ${g.source.padEnd(19)} ${g.title.slice(0, 110)}`);
    return;
  }
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, `${JSON.stringify({ generated: new Date().toISOString(), surfaced: today(), gaps }, null, 2)}\n`, "utf8");
  console.error(`\nWrote ${gaps.length} gap record(s) → ${OUT}\nNext: in g2p-wiki/tools, \`npm run elicit:triage\` (routes them to sinks).`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
