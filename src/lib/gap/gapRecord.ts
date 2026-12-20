/**
 * GapRecord — the shared object every gap producer emits.
 *
 * MIRROR of g2p-wiki tools/src/elicit/gapRecord.ts. The two repos are separate
 * packages, so the type is duplicated; keep them in sync. See that file for the
 * full doc on producers and sinks. The short version:
 *
 *   producers: feedback | query-frequency | persona-elicitation | taxonomy-scan
 *   sinks:     source-fix | synthesis-fix | lesson | not-a-gap  (set at triage)
 *
 * The advisor emits the `feedback`, `query-frequency`, and `persona-elicitation`
 * producers; the wiki elicit engine emits `taxonomy-scan` and consumes all four.
 */

/**
 * feedback           a user rated / annotated an answer (advisor chat 👍👎, or MCP submit_feedback)
 * query-frequency    a question asked a lot
 * persona-elicitation an AI persona flunked a bank question against the real advisor path
 * taxonomy-scan      static coverage scan
 * agent-report       an external AI tool, via the MCP server's report_gap, said the wiki lacked an answer
 * retrieval-struggle MCP searches the wiki could not serve (weak top score, or a chain of rephrasings)
 */
export type GapSource =
  | "feedback"
  | "query-frequency"
  | "persona-elicitation"
  | "taxonomy-scan"
  | "agent-report"
  | "retrieval-struggle";

export type Persona = "evaluator" | "developer" | "implementer" | "operator";

export type GapSink = "source-fix" | "synthesis-fix" | "lesson" | "not-a-gap";

export type GapStatus = "open" | "triaged" | "in-progress" | "resolved" | "not-applicable";

export type CriticVerdict = "answered" | "partial" | "failed";

/** One page the advisor retrieved (or opened) while answering. Separates a
 * retrieval-miss (never ranked) from a synthesis-miss (fetched but unused). */
export interface RetrievalHit {
  slug: string;
  score: number;
  fetched: boolean;
}

export interface Critic {
  verdict: CriticVerdict;
  reason: string;
}

export interface Demand {
  count: number;
  thumbs_up: number;
  thumbs_down: number;
}

export interface GapRecord {
  id: string;
  title: string;
  question: string;

  source: GapSource;
  persona: Persona | null;
  surfaced: string;
  demand: Demand;

  retrieval_trace: RetrievalHit[];
  answer_excerpt: string;
  critic: Critic | null;
  model: string | null;

  candidate_pages: string[];

  sink: GapSink | null;
  target: string | null;
  priority: number;
  status: GapStatus;

  jira: { key: string; epic: string } | null;
  resolved_by: string | null;

  // Set by the wiki's `elicit triage` step — one-line why this sink was chosen.
  triage_rationale?: string;
}

/** deficit: failed=3, partial=1, answered=0 (mirrors taxonomy-scan DEFICIT). */
export function deficitFor(verdict: CriticVerdict): number {
  return verdict === "failed" ? 3 : verdict === "partial" ? 1 : 0;
}

/** Priority shared with the wiki ledger: weight × deficit × log-damped demand. */
export function gapPriority(weight: number, deficit: number, demand: Demand): number {
  const asked = Math.max(demand.count, demand.thumbs_down);
  const demandFactor = 1 + Math.log2(1 + asked);
  return Number((weight * deficit * demandFactor).toFixed(2));
}
