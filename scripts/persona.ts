/**
 * Persona harness — proactive gap-finder + eval set for the advisor.
 *
 * Instead of waiting for real users to hit holes, we make an AI persona ask the
 * questions its audience actually asks, run each through the REAL advisor Chat
 * path (chatSystemPrompt + runToolLoop + the wiki tools + the OpenRouter model —
 * the exact pipeline the web app uses, same as `npm run ask`), then have a
 * critic score the answer. Weak answers become GapRecords the wiki elicit ledger
 * folds in and triage routes to a sink (source-fix / synthesis-fix / lesson).
 *
 * Because it runs the real path, the question bank doubles as a regression /
 * eval set: run it against two models and compare pass rates.
 *
 * Usage:
 *   npm run persona                 # operator bank (default), all questions
 *   npm run persona -- operator     # explicit persona
 *   npm run persona -- operator --only spar-bulk-link-fa,spar-add-bank
 *   npm run persona -- operator --limit 3
 *   npm run persona -- evaluator --only-failed   # regression: re-run prior gaps only
 *
 * Cost knobs (input tokens dominate — every iteration re-sends the whole context):
 *   PERSONA_MAX_ITERATIONS   cap the tool loop for bulk runs (default 10)
 *   MAX_TOOL_ITERATIONS      interactive-chat cap (default 20)
 *   CHAT_INDEX_SUMMARY_CHARS trim the inlined wiki index (default 40; 0 = titles only)
 *   TOOL_RESULT_BUDGET       cap accumulated tool output (default 120000 chars)
 *   INPUT_COST_PER_MTOK      $/1M input tokens for the run estimate (default 1.0)
 *
 * Env (.env):
 *   OPENROUTER_API_KEY / OPENROUTER_MODEL   the advisor answer model
 *   PERSONA_CRITIC_MODEL                    critic model (default: the chat model)
 *   WIKI_PATH                               path to the g2p-wiki clone (default ../g2p-wiki)
 *   PERSONA_OUT                             output JSON (default data/persona-gaps/<persona>.json)
 */

import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getWikiClient } from "../src/lib/wiki/client";
import { chatSystemPrompt } from "../src/lib/prompts/chat";
import { getLLM } from "../src/lib/llm";
import { runToolLoop } from "../src/lib/llm/tools";
import { claudeGenerate } from "./claudeCli";
import {
  type CriticVerdict,
  type GapRecord,
  type Persona,
  type RetrievalHit,
  deficitFor,
  gapPriority,
} from "../src/lib/gap/gapRecord";

const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const RESET = "\x1b[0m";

/** Iteration cap for bulk persona runs (interactive chat keeps MAX_TOOL_ITERATIONS). */
const PERSONA_MAX_ITERATIONS = Number(process.env.PERSONA_MAX_ITERATIONS ?? 10);
/** $ per 1M tokens, for the run-cost estimate. Defaults: Haiku 4.5 ($1 / $5).
 *  Cache reads bill at ~0.1x input and cache writes at ~1.25x — without those
 *  multipliers a cached run looks ~10x more expensive than it is. */
const INPUT_COST_PER_MTOK = Number(process.env.INPUT_COST_PER_MTOK ?? 1.0);
const OUTPUT_COST_PER_MTOK = Number(process.env.OUTPUT_COST_PER_MTOK ?? 5.0);

interface BankQuestion {
  id: string;
  area: string;
  q: string;
  weight?: number;
}
interface Bank {
  persona: Persona;
  description: string;
  weight: number;
  questions: BankQuestion[];
}

// ── retrieval tracer ───────────────────────────────────────────────────────
// getWikiClient() returns a fresh FilesystemWikiClient each call and the tool
// loop makes its own internally, so we patch search()/getPage() on the shared
// prototype to record — faithfully — every page the loop ranked (with real
// scores) and every page it actually opened. tools.ts stays untouched.
interface TraceState {
  searchBest: Map<string, number>; // slug → best score seen across searches
  fetched: Set<string>; // slugs opened via wiki_get_page
}
function installTracer(): { snapshot: () => RetrievalHit[]; reset: () => void; uninstall: () => void } {
  const proto = Object.getPrototypeOf(getWikiClient()) as {
    search: (q: string, limit?: number) => Promise<{ slug: string; score: number }[]>;
    getPage: (slug: string) => Promise<{ slug: string } | null>;
  };
  const origSearch = proto.search;
  const origGet = proto.getPage;
  let state: TraceState = { searchBest: new Map(), fetched: new Set() };

  proto.search = async function (this: unknown, q: string, limit?: number) {
    const hits = await origSearch.call(this, q, limit);
    for (const h of hits) {
      const prev = state.searchBest.get(h.slug);
      if (prev === undefined || h.score > prev) state.searchBest.set(h.slug, h.score);
    }
    return hits;
  };
  proto.getPage = async function (this: unknown, slug: string) {
    const page = await origGet.call(this, slug);
    if (page) state.fetched.add(page.slug);
    return page;
  };

  return {
    snapshot() {
      const slugs = new Set<string>([...state.searchBest.keys(), ...state.fetched]);
      return [...slugs]
        .map((slug) => ({
          slug,
          score: Number((state.searchBest.get(slug) ?? 0).toFixed(5)),
          fetched: state.fetched.has(slug),
        }))
        .sort((a, b) => Number(b.fetched) - Number(a.fetched) || b.score - a.score);
    },
    reset() {
      state = { searchBest: new Map(), fetched: new Set() };
    },
    uninstall() {
      proto.search = origSearch;
      proto.getPage = origGet;
    },
  };
}

// ── critic ─────────────────────────────────────────────────────────────────
const CRITIC_SYSTEM = `You are a strict documentation QA reviewer for OpenG2P, a digital public infrastructure platform for government-to-person (G2P) programmes.

You are given: a question a GOVERNMENT OPERATOR (a non-engineer administrator running a live deployment) asked the advisor, the advisor's ANSWER, and the list of wiki pages the advisor retrieved while answering.

Judge ONLY whether the answer actually and completely resolves the operator's question:
- "answered": concrete, correct, complete enough to act on. Every distinct part of the question is addressed.
- "partial": on-topic but incomplete — misses a named actor/option the question raised, gives no concrete steps, or is vague/hedged.
- "failed": wrong, off-topic, or says it cannot find the information.

Be strict about COMPLETENESS: if the question names multiple actors or options (e.g. "can a bank OR the beneficiary do it?"), every one must be addressed or it is at best "partial".

Return ONLY a JSON object, no prose, no code fence:
{"verdict":"answered|partial|failed","reason":"one sentence on what is missing or wrong (empty if answered)","missing":"the specific fact/step that should have been in the answer (empty if answered)"}`;

function parseCritic(raw: string): { verdict: CriticVerdict; reason: string; missing: string } {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  const brace = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (brace >= 0 && end > brace) text = text.slice(brace, end + 1);
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    const v = String(o.verdict ?? "").toLowerCase();
    const verdict: CriticVerdict = v === "answered" ? "answered" : v === "failed" ? "failed" : "partial";
    return { verdict, reason: String(o.reason ?? ""), missing: String(o.missing ?? "") };
  } catch {
    // Unparseable → treat as partial so it surfaces for human review rather than being silently dropped.
    return { verdict: "partial", reason: `critic output unparseable: ${text.slice(0, 120)}`, missing: "" };
  }
}

function kebab(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function parseArgs(argv: string[]): {
  persona: string;
  only: Set<string> | null;
  limit: number | null;
  onlyFailed: boolean;
} {
  const positional: string[] = [];
  let only: Set<string> | null = null;
  let limit: number | null = null;
  let onlyFailed = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--only") only = new Set((argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--limit") limit = Math.max(1, Number(argv[++i] ?? "0")) || null;
    else if (a === "--only-failed") onlyFailed = true;
    else positional.push(a);
  }
  return { persona: positional[0] ?? "operator", only, limit, onlyFailed };
}

/**
 * Regression mode: the question ids that produced a gap in the PREVIOUS run.
 * Re-running just these is the cheap way to check whether a documentation or
 * retrieval fix actually landed — a full bank re-run costs many times more and
 * mostly re-confirms questions that already pass.
 */
async function previouslyFailedIds(outPath: string): Promise<Set<string> | null> {
  try {
    const prior = JSON.parse(await readFile(outPath, "utf8")) as { gaps?: GapRecord[] };
    const ids = (prior.gaps ?? [])
      .map((g) => g.id.replace(/^[a-z]+-/, "")) // gap id is `<persona>-<questionId>`
      .filter(Boolean);
    return ids.length > 0 ? new Set(ids) : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const { persona, only, limit, onlyFailed } = parseArgs(process.argv.slice(2));

  // Prefer the taxonomy-derived bank the wiki generates (elicit persona-generate),
  // which lives versioned alongside the taxonomy it came from. Fall back to a
  // local hand-authored bank under data/personas/.
  const wikiRoot = process.env.WIKI_PATH || resolve(__dirname, "..", "..", "g2p-wiki");
  const bankCandidates = [
    resolve(wikiRoot, "elicitation", "personas", `${persona}.json`),
    resolve(__dirname, "..", "data", "personas", `${persona}.json`),
  ];
  let bank: Bank | null = null;
  let bankPath = "";
  for (const p of bankCandidates) {
    try {
      bank = JSON.parse(await readFile(p, "utf8")) as Bank;
      bankPath = p;
      break;
    } catch {
      /* try next */
    }
  }
  if (!bank) {
    console.error(`No question bank for persona '${persona}'. Looked in:\n  ${bankCandidates.join("\n  ")}`);
    process.exit(1);
  }
  console.error(`${DIM}[persona] bank: ${bankPath}${RESET}`);
  const outPath = process.env.PERSONA_OUT || resolve(__dirname, "..", "data", "persona-gaps", `${persona}.json`);

  let questions = bank.questions;
  if (onlyFailed) {
    const failedIds = await previouslyFailedIds(outPath);
    if (!failedIds) {
      console.error(`${YELLOW}--only-failed: no prior gaps found in ${outPath}; nothing to re-run.${RESET}`);
      process.exit(0);
    }
    questions = questions.filter((q) => failedIds.has(q.id));
    console.error(`${DIM}[persona] regression mode — re-running ${questions.length} previously-failing question(s).${RESET}`);
  }
  if (only) questions = questions.filter((q) => only.has(q.id));
  if (limit) questions = questions.slice(0, limit);
  if (questions.length === 0) {
    console.error(`No questions selected for persona '${persona}'.`);
    process.exit(1);
  }

  const wiki = getWikiClient();
  const { index } = await wiki.getContextBundle();
  const system = chatSystemPrompt({ index });

  const answerer = getLLM("chat");
  // The critic is OFFLINE QA, not a simulated advisor reply, so it runs on the
  // free Claude CLI subscription (stronger judge than the cheap answer model).
  // Only the answerer uses the OpenRouter API, because only it must reproduce
  // what a real advisor user gets. PERSONA_CRITIC_MODEL is a Claude model/alias.
  const criticModel = process.env.PERSONA_CRITIC_MODEL || process.env.CLAUDE_MODEL || "sonnet";
  const tracer = installTracer();

  console.error(
    `${DIM}[persona] ${persona} | ${questions.length} questions | answerer=${answerer.model} (openrouter) | critic=${criticModel} (claude cli)${RESET}\n`,
  );

  // Persist after every question, not just at the end. A run is expensive; a
  // crash, a rate-limit abort, or Ctrl-C used to discard the whole thing.
  // Partial results are still useful — and still triage-able.
  async function persist(): Promise<void> {
    const graded = summary.length;
    const passed = summary.filter((x) => x.verdict === "answered").length;
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(
      outPath,
      JSON.stringify(
        {
          persona,
          answerer: answerer.model,
          critic: criticModel,
          generated_at: new Date().toISOString(),
          attempted: questions.length,
          graded,
          errored_count: errored.length,
          pass_rate: graded > 0 ? passed / graded : 0,
          coverage: questions.length > 0 ? graded / questions.length : 0,
          complete: graded + errored.length >= questions.length,
          input_tokens: costs.reduce((a, c) => a + c.inputTokens, 0),
          costs,
          errored,
          gaps: [...gaps].sort((a, b) => b.priority - a.priority),
        },
        null,
        2,
      ),
    );
  }

  const surfaced = `${new Date().toISOString().slice(0, 10)}, persona-elicitation run (${persona})`;
  const gaps: GapRecord[] = [];
  const summary: { id: string; verdict: CriticVerdict; missing: string }[] = [];
  /** Questions that never produced an answer — untested, not passed and not failed. */
  const errored: { id: string; reason: string }[] = [];
  /** Per-question context cost. Every tool iteration re-sends the whole
   *  conversation, so input tokens (not output) dominate the bill; measuring
   *  per question shows which few questions drive most of the spend. */
  const costs: { id: string; iterations: number; inputTokens: number }[] = [];
  /** Real billed usage (Anthropic path). Cache reads are the whole point of
   *  prompt caching, so the cost line must weight them, not count raw tokens. */
  const billed = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let haveUsage = false;

  for (const bq of questions) {
    tracer.reset();
    process.stderr.write(`${CYAN}▸ ${bq.id}${RESET} ${DIM}${bq.q}${RESET}\n`);

    // 1) real advisor answer path
    let answer = "";
    try {
      const res = await runToolLoop({
        client: answerer.client,
        model: answerer.model,
        anthropic: answerer.anthropic,
        messages: [
          { role: "system", content: system },
          { role: "user", content: bq.q },
        ],
        temperature: 0.3,
        forceToolOnFirstIteration: true,
        // Bulk runs cap the tail: an unbounded loop can spend many iterations
        // re-sending the full context for marginal gain. Interactive chat keeps
        // the higher default.
        maxIterations: PERSONA_MAX_ITERATIONS,
        onContent: (d) => {
          answer += d;
        },
        onToolCall: () => {},
      });
      answer = res.finalText || answer;
      costs.push({
        id: bq.id,
        iterations: res.iterations,
        inputTokens: Math.round(res.approxInputChars / 4), // ~4 chars/token
      });
      if (res.usage) {
        haveUsage = true;
        billed.input += res.usage.input;
        billed.output += res.usage.output;
        billed.cacheRead += res.usage.cacheRead;
        billed.cacheWrite += res.usage.cacheWrite;
      }
    } catch (e) {
      // NOT a gap — the question was never actually tested (context overflow,
      // network reset, ...). Track it so the summary can't overstate coverage
      // by silently dropping it from the denominator.
      const reason = (e as Error).message;
      console.error(`${RED}  answer failed (not tested): ${reason}${RESET}`);
      errored.push({ id: bq.id, reason: reason.slice(0, 300) });
      continue;
    }

    const trace = tracer.snapshot();

    // 2) critic — Claude CLI (subscription), not the API. Offline QA, not a
    //    simulated advisor reply, so it stays off OpenRouter.
    let critic;
    try {
      const raw = await claudeGenerate({
        model: criticModel,
        system: CRITIC_SYSTEM,
        user:
          `QUESTION:\n${bq.q}\n\n` +
          `ANSWER:\n${answer}\n\n` +
          `PAGES RETRIEVED (slug · score · fetched):\n` +
          (trace.length
            ? trace.map((h) => `- ${h.slug} · ${h.score} · ${h.fetched ? "opened" : "ranked-only"}`).join("\n")
            : "(none)"),
      });
      critic = parseCritic(raw);
    } catch (e) {
      critic = { verdict: "partial" as CriticVerdict, reason: `critic call failed: ${(e as Error).message}`, missing: "" };
    }

    const color = critic.verdict === "answered" ? GREEN : critic.verdict === "failed" ? RED : YELLOW;
    console.error(`  ${color}${critic.verdict}${RESET} ${DIM}${critic.reason}${RESET}\n`);
    summary.push({ id: bq.id, verdict: critic.verdict, missing: critic.missing });

    // 3) emit a GapRecord for anything short of "answered"
    if (critic.verdict !== "answered") {
      const weight = bq.weight ?? bank.weight;
      const demand = { count: 1, thumbs_up: 0, thumbs_down: critic.verdict === "failed" ? 1 : 0 };
      gaps.push({
        id: `${persona}-${bq.id}`,
        title: critic.missing || `Operator answer incomplete: ${bq.id}`,
        question: bq.q,
        source: "persona-elicitation",
        persona: bank.persona,
        surfaced,
        demand,
        retrieval_trace: trace,
        answer_excerpt: answer.slice(0, 800),
        critic: { verdict: critic.verdict, reason: critic.reason },
        model: answerer.model,
        candidate_pages: trace.filter((h) => h.fetched).map((h) => h.slug),
        sink: null,
        target: null,
        priority: gapPriority(weight, deficitFor(critic.verdict), demand),
        status: "open",
        jira: null,
        resolved_by: null,
      });
    }

    await persist();
  }

  tracer.uninstall();

  // ── output + rollup summary ────────────────────────────────────────────
  const counts = summary.reduce(
    (a, s) => ((a[s.verdict] = (a[s.verdict] ?? 0) + 1), a),
    {} as Record<CriticVerdict, number>,
  );
  const graded = summary.length;
  const passed = counts.answered ?? 0;
  const attempted = questions.length;
  const passRate = graded > 0 ? (passed / graded) * 100 : 0;
  const coverage = attempted > 0 ? (graded / attempted) * 100 : 0;
  console.error(
    `${DIM}────────────────────────────────────────────${RESET}\n` +
      `Persona '${persona}': ${GREEN}${passed} answered${RESET} · ${YELLOW}${counts.partial ?? 0} partial${RESET} · ` +
      `${RED}${counts.failed ?? 0} failed${RESET} · ${RED}${errored.length} errored${RESET}\n` +
      `  pass rate ${passRate.toFixed(0)}% of ${graded} graded | coverage ${coverage.toFixed(0)}% (${graded}/${attempted} of the bank)`,
  );
  // Cost profile — input tokens dominate, and a few retrieval-heavy questions
  // usually drive most of the spend. Surfacing the top offenders makes the next
  // optimisation obvious instead of guesswork.
  if (costs.length > 0) {
    const totalTokens = costs.reduce((a, c) => a + c.inputTokens, 0);
    const avgIters = costs.reduce((a, c) => a + c.iterations, 0) / costs.length;
    if (haveUsage) {
      // Real billing: full-price input + cache reads at 0.1x + writes at 1.25x.
      const cost =
        ((billed.input + billed.cacheRead * 0.1 + billed.cacheWrite * 1.25) / 1_000_000) * INPUT_COST_PER_MTOK +
        (billed.output / 1_000_000) * OUTPUT_COST_PER_MTOK;
      const cachedPct =
        (billed.cacheRead / Math.max(1, billed.input + billed.cacheRead + billed.cacheWrite)) * 100;
      console.error(
        `${DIM}  billed: ${(billed.input / 1000).toFixed(0)}K input + ${(billed.cacheRead / 1000).toFixed(0)}K cache-read ` +
          `+ ${(billed.cacheWrite / 1000).toFixed(0)}K cache-write + ${(billed.output / 1000).toFixed(0)}K output · ` +
          `${cachedPct.toFixed(0)}% cached · avg ${avgIters.toFixed(1)} it/question · ACTUAL ~$${cost.toFixed(3)}${RESET}`,
      );
      console.error(
        `${DIM}  (uncached this would have been ~$${((totalTokens / 1_000_000) * INPUT_COST_PER_MTOK).toFixed(2)})${RESET}`,
      );
    } else {
      const est = (totalTokens / 1_000_000) * INPUT_COST_PER_MTOK;
      console.error(
        `${DIM}  ~${(totalTokens / 1000).toFixed(0)}K input tokens · avg ${avgIters.toFixed(1)} iterations/question · ` +
          `est. $${est.toFixed(2)} input @ $${INPUT_COST_PER_MTOK}/MTok (no cache data)${RESET}`,
      );
    }
    const top = [...costs].sort((a, b) => b.inputTokens - a.inputTokens).slice(0, 3);
    console.error(
      `${DIM}  most expensive: ${top.map((c) => `${c.id} (${(c.inputTokens / 1000).toFixed(0)}K, ${c.iterations} it)`).join(" · ")}${RESET}`,
    );
  }

  if (errored.length > 0) {
    console.error(
      `${YELLOW}  ${errored.length} question(s) were NEVER TESTED — the pass rate above excludes them.${RESET}`,
    );
    for (const e of errored.slice(0, 5)) console.error(`${DIM}    ${e.id}: ${e.reason.slice(0, 110)}${RESET}`);
    if (errored.length > 5) console.error(`${DIM}    …and ${errored.length - 5} more (see errored[] in the output JSON)${RESET}`);
  }

  gaps.sort((a, b) => b.priority - a.priority);
  await persist();
  console.error(`${DIM}[persona] wrote ${gaps.length} gap record(s) → ${outPath}${RESET}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
