/**
 * Phase 2 build job endpoint.
 *
 *   POST  /api/projects/{id}/build   → start a new build job (rejects if one is running)
 *   GET   /api/projects/{id}/build   → return { job, preflight } —
 *           job: the most recent build job for this project (or null);
 *           preflight: { ready: boolean, missing: MissingInput[] } so the UI
 *           can gate the Start button without a wasted POST round-trip.
 *
 * The actual streaming log lives at .../build/events (SSE). This endpoint
 * just kicks off the orchestrator and returns the job row; the UI then
 * subscribes to events.
 */

import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { getProject } from "@/lib/services/projects";
import { getCurrentBuildJob } from "@/lib/services/buildJobs";
import { runBuildJob } from "@/lib/build/orchestrator";
import { BuildInputsMissingError, validateBuildInputs } from "@/lib/build/inputs";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });

  const job = await getCurrentBuildJob(project.id);

  // Preflight: dry-run validation so the UI can disable the Start button
  // (with the missing-inputs list as a tooltip) instead of letting the user
  // click and discover the error after a POST round-trip.
  let preflight: { ready: boolean; missing: { key: string; hint: string }[] };
  try {
    validateBuildInputs(project);
    preflight = { ready: true, missing: [] };
  } catch (e) {
    if (e instanceof BuildInputsMissingError) {
      preflight = { ready: false, missing: e.missing };
    } else {
      preflight = {
        ready: false,
        missing: [{ key: "_error", hint: (e as Error).message }],
      };
    }
  }

  return NextResponse.json({ job, preflight });
}

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Pre-flight: synchronous input validation. Done here (not inside
  // runBuildJob) so the route can surface a 422 with the missing list back
  // to the UI. runBuildJob is async and any throws inside it after the
  // background dispatch wouldn't be catchable from the request handler.
  try {
    validateBuildInputs(project);
  } catch (e) {
    if (e instanceof BuildInputsMissingError) {
      return NextResponse.json(
        { error: "missing_inputs", missing: e.missing, message: e.message },
        { status: 422 },
      );
    }
    return NextResponse.json(
      { error: "validation_failed", message: (e as Error).message },
      { status: 500 },
    );
  }

  // Pre-flight: refuse if a job is already running for this project.
  const existing = await getCurrentBuildJob(project.id);
  if (existing?.status === "running") {
    return NextResponse.json(
      {
        error: "already_running",
        existing_job_id: existing.id,
        message: `A build job is already running (${existing.id}). Wait for it to finish before starting another.`,
      },
      { status: 409 },
    );
  }

  // Inputs are good — kick off the orchestrator in the background. It can
  // take many minutes (CI polling alone can run 5+ min). The response
  // returns the freshly created build_job row; the UI follows progress via
  // the SSE events endpoint.
  const runPromise = runBuildJob({ projectId: project.id, userId: user.id });
  void runPromise.catch((e) => {
    console.error(`[build] orchestrator threw for project ${project.id}:`, e);
  });

  // Wait briefly for the NEW build_jobs row to land so the client gets a
  // running job to subscribe with. We must filter by status='running' here:
  // if we just returned the most recent row, we'd hand back the previous
  // run's terminal job during the ~100ms gap before the orchestrator
  // creates the new one. That would leave the panel stuck because the SSE
  // would close immediately on a terminal job.
  let job: Awaited<ReturnType<typeof getCurrentBuildJob>> = null;
  for (let i = 0; i < 60; i++) {
    const candidate = await getCurrentBuildJob(project.id);
    if (candidate?.status === "running") {
      job = candidate;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return NextResponse.json({ job }, { status: 202 });
}
