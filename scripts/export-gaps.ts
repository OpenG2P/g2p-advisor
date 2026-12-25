/**
 * export:gaps — turn advisor feedback into GapRecords for the wiki's triage.
 *
 *   npm run export:gaps            # writes data/field-gaps/field-gaps.json
 *   npm run export:gaps -- --dry   # print what would be written
 *
 * Input: Postgres answer_feedback, 👎 or a note, status=open. The MCP server's
 * feedback, gap reports and search logs are exported in g2p-wiki, by the
 * command of the same name in its tools/.
 *
 * Output is read by `npm run elicit:triage` in g2p-wiki. Record ids are stable
 * hashes, so re-running keeps earlier triage decisions.
 *
 * PRIVACY: free text from real users can carry client details. Everything is
 * passed through scrub() (emails, phone numbers, long digit IDs, URLs with
 * query strings). That is a floor, not a guarantee — names and organisations
 * are not detected. Review the output before it leaves the machine.
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Pool } from "pg";
import { type GapRecord, type GapSource, type Persona, type RetrievalHit, gapPriority } from "../src/lib/gap/gapRecord";

const OUT = resolve("data/field-gaps/field-gaps.json");

// ── helpers ────────────────────────────────────────────────────────────────

function scrub(s: string): string {
  return s
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/https?:\/\/\S+\?\S+/g, "[url]")
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[number]");
}

const norm = (q: string) => q.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
const idFor = (source: GapSource, key: string) => `${source}-${createHash("sha1").update(norm(key)).digest("hex").slice(0, 10)}`;
const today = () => new Date().toISOString().slice(0, 10);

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

// ── advisor chat / project feedback (Postgres) ────────────────────────────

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

// ── main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry");
  const parts = {
    "advisor feedback": await fromAdvisorFeedback(),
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

  for (const [name, { gaps: g, note }] of Object.entries(parts)) console.error(`  ${name.padEnd(22)} ${String(g.length).padStart(3)} gap(s)  — ${note}`);
  console.error(`  ${"TOTAL (deduplicated)".padEnd(22)} ${String(gaps.length).padStart(3)}`);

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
