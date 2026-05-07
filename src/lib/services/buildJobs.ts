/**
 * Build-job state + event feed for Phase 2.
 *
 * One linear, abort-on-error job per project. The single-running invariant
 * is enforced by a partial unique index on the build_jobs table (see
 * migrations/0002_build_jobs.sql) — concurrent attempts to start a second
 * job will fail with `BuildJobAlreadyRunningError`.
 *
 * Events are persisted to the DB (durable + late-join) AND fan-out to an
 * in-process EventEmitter so SSE clients get live updates without polling.
 * Both paths are best-effort coupled: the DB write is the source of truth;
 * the emitter is a real-time hint. SSE clients should reconcile by tailing
 * `since_id` after a reconnect to avoid missing events.
 */

import "server-only";
import { EventEmitter } from "node:events";
import { query, queryOne } from "../db";

export type BuildJobStatus = "running" | "succeeded" | "failed" | "aborted";
export type BuildEventKind = "step_start" | "step_done" | "step_fail" | "log" | "summary";

export interface BuildJob {
  id: string;
  project_id: string;
  phase: number;
  status: BuildJobStatus;
  current_step: string | null;
  error_message: string | null;
  artifacts: Record<string, unknown>;
  started_at: string;
  completed_at: string | null;
}

export interface BuildJobEvent {
  id: number;
  build_job_id: string;
  kind: BuildEventKind;
  step: string | null;
  message: string;
  data: Record<string, unknown> | null;
  created_at: string;
}

export class BuildJobAlreadyRunningError extends Error {
  constructor(public readonly projectId: string, public readonly existingJobId: string) {
    super(
      `Project ${projectId} already has a running build job (${existingJobId}). ` +
        `Wait for it to finish or abort it before starting another.`,
    );
    this.name = "BuildJobAlreadyRunningError";
  }
}

// Singleton in-process bus for event fan-out. Survives module reloads in dev
// via globalThis caching so SSE subscribers don't get orphaned across HMR.
const globalForBus = globalThis as unknown as { _buildJobBus?: EventEmitter };
function bus(): EventEmitter {
  if (!globalForBus._buildJobBus) {
    const em = new EventEmitter();
    em.setMaxListeners(0); // many SSE clients per server
    globalForBus._buildJobBus = em;
  }
  return globalForBus._buildJobBus;
}

function channel(jobId: string): string {
  return `job:${jobId}`;
}

export async function createBuildJob(projectId: string, phase = 2): Promise<BuildJob> {
  try {
    const job = await queryOne<BuildJob>(
      `INSERT INTO build_jobs (project_id, phase) VALUES ($1, $2) RETURNING *`,
      [projectId, phase],
    );
    if (!job) throw new Error("INSERT ... RETURNING * yielded no row");
    return job;
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.includes("uq_build_jobs_one_running_per_project")) {
      const existing = await queryOne<{ id: string }>(
        `SELECT id FROM build_jobs WHERE project_id = $1 AND status = 'running'`,
        [projectId],
      );
      throw new BuildJobAlreadyRunningError(projectId, existing?.id ?? "<unknown>");
    }
    throw e;
  }
}

export async function getBuildJob(jobId: string): Promise<BuildJob | null> {
  return queryOne<BuildJob>(`SELECT * FROM build_jobs WHERE id = $1`, [jobId]);
}

export async function getCurrentBuildJob(projectId: string): Promise<BuildJob | null> {
  // Most recent run for this project, regardless of status. Callers wanting
  // "is something running?" should check status === 'running'.
  return queryOne<BuildJob>(
    `SELECT * FROM build_jobs WHERE project_id = $1 ORDER BY started_at DESC LIMIT 1`,
    [projectId],
  );
}

export async function setCurrentStep(jobId: string, step: string): Promise<void> {
  await query(`UPDATE build_jobs SET current_step = $1 WHERE id = $2`, [step, jobId]);
}

export async function markSucceeded(
  jobId: string,
  artifacts: Record<string, unknown> = {},
): Promise<void> {
  await query(
    `UPDATE build_jobs
        SET status = 'succeeded',
            current_step = NULL,
            artifacts = $2,
            completed_at = NOW()
      WHERE id = $1 AND status = 'running'`,
    [jobId, artifacts],
  );
}

export async function markFailed(jobId: string, errorMessage: string): Promise<void> {
  await query(
    `UPDATE build_jobs
        SET status = 'failed',
            error_message = $2,
            completed_at = NOW()
      WHERE id = $1 AND status = 'running'`,
    [jobId, errorMessage],
  );
}

export async function markAborted(jobId: string, reason: string): Promise<void> {
  await query(
    `UPDATE build_jobs
        SET status = 'aborted',
            error_message = $2,
            completed_at = NOW()
      WHERE id = $1 AND status = 'running'`,
    [jobId, reason],
  );
}

export interface AppendEventArgs {
  jobId: string;
  kind: BuildEventKind;
  step?: string;
  message: string;
  data?: Record<string, unknown>;
}

export async function appendEvent(args: AppendEventArgs): Promise<BuildJobEvent> {
  const event = await queryOne<BuildJobEvent>(
    `INSERT INTO build_job_events (build_job_id, kind, step, message, data)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [args.jobId, args.kind, args.step ?? null, args.message, args.data ?? null],
  );
  if (!event) throw new Error("INSERT ... RETURNING * yielded no row");
  bus().emit(channel(args.jobId), event);
  return event;
}

export async function listEvents(jobId: string, sinceId = 0, limit = 500): Promise<BuildJobEvent[]> {
  return query<BuildJobEvent>(
    `SELECT * FROM build_job_events
      WHERE build_job_id = $1 AND id > $2
      ORDER BY id ASC
      LIMIT $3`,
    [jobId, sinceId, limit],
  );
}

/**
 * Subscribe to live events for a job. Returns an unsubscribe function.
 * The subscriber receives every event appendEvent() writes from this point
 * onward. To replay history, call listEvents() first then subscribe — the
 * SSE route does exactly this.
 */
export function subscribeToEvents(
  jobId: string,
  listener: (event: BuildJobEvent) => void,
): () => void {
  const ch = channel(jobId);
  bus().on(ch, listener);
  return () => bus().off(ch, listener);
}
