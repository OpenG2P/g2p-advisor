-- Phase 2 build orchestration.
--
-- One linear, abort-on-error build job per project. The orchestrator never
-- pauses or resumes mid-flight; on failure the implementer fixes the input
-- and re-runs the whole job. Re-runs reuse the GitLab repos but rewrite
-- workspace state, so we keep history of every run for traceability.

CREATE TABLE IF NOT EXISTS build_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  phase           INTEGER NOT NULL DEFAULT 2,
  -- idle is never persisted (no row) — only running/succeeded/failed/aborted exist.
  status          TEXT NOT NULL DEFAULT 'running',
  -- The active step name from the playbook's Activity list (e.g.
  -- "prepare_gitlab_workspace"). NULL while the job is queued or after exit.
  current_step    TEXT,
  -- Populated when status moves to 'failed'. Plain message intended for the
  -- implementer; full stack/log lives on the build_job_events row that fired
  -- the failure.
  error_message   TEXT,
  -- Artefacts produced by the run — GitLab project URLs, container-registry
  -- image refs, sandbox URL. JSON shape is the orchestrator's contract; the
  -- DB only stores it.
  artifacts       JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ,
  CHECK (status IN ('running', 'succeeded', 'failed', 'aborted'))
);
CREATE INDEX IF NOT EXISTS idx_build_jobs_project_id ON build_jobs(project_id, started_at DESC);

-- Only one job may be in 'running' state per project at a time. This is the
-- single-linear-job invariant the orchestrator relies on. Re-runs after a
-- terminal status are fine; concurrent runs are not.
CREATE UNIQUE INDEX IF NOT EXISTS uq_build_jobs_one_running_per_project
  ON build_jobs(project_id) WHERE status = 'running';

-- Append-only log feed for the Build Activity Panel. Consumers tail by id.
-- The orchestrator writes here as it advances; the SSE route reads + streams.
CREATE TABLE IF NOT EXISTS build_job_events (
  id            BIGSERIAL PRIMARY KEY,
  build_job_id  UUID NOT NULL REFERENCES build_jobs(id) ON DELETE CASCADE,
  -- step_start  — orchestrator entered an Activity (current_step set to this)
  -- step_done   — Activity completed successfully
  -- step_fail   — Activity failed; job will transition to failed
  -- log         — free-form line (compile output, gitlab CI poll status, etc)
  -- summary     — final structured payload posted at job exit (success or fail)
  kind          TEXT NOT NULL,
  step          TEXT,                                  -- Activity name; null for setup/teardown lines
  message       TEXT NOT NULL,
  data          JSONB,                                 -- optional structured payload
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (kind IN ('step_start', 'step_done', 'step_fail', 'log', 'summary'))
);
CREATE INDEX IF NOT EXISTS idx_build_job_events_job_id ON build_job_events(build_job_id, id);
