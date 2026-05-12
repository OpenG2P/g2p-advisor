/**
 * Abort the project's currently-running build job.
 *
 *   POST /api/projects/{id}/build/abort
 *
 * Marks the build_jobs row as `aborted` with a "user requested abort"
 * message. The orchestrator co-operatively notices the status change between
 * steps (see runStep in orchestrator.ts) and bails out — but a step
 * already in flight will finish naturally first (e.g. an in-progress git
 * clone or LLM call). The SSE poll detects the terminal status within a few
 * seconds and closes the stream.
 *
 * Idempotent — calling on a job that's already terminal returns 200 with
 * the current state.
 */

import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { getProject } from "@/lib/services/projects";
import {
  appendEvent,
  getCurrentBuildJob,
  markAborted,
} from "@/lib/services/buildJobs";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });

  const job = await getCurrentBuildJob(project.id);
  if (!job) return NextResponse.json({ error: "no build job for this project" }, { status: 404 });

  if (job.status !== "running") {
    return NextResponse.json({ job, message: `Job already ${job.status}.` });
  }

  await markAborted(job.id, "Aborted by user");
  // Emit a summary event immediately so any connected SSE clients see the
  // abort right away, without waiting for the orchestrator's own catch block
  // to run (which could be tied up on a long-running step).
  try {
    await appendEvent({
      jobId: job.id,
      kind: "summary",
      message: "Build aborted by user.",
      data: { status: "aborted", reason: "Aborted by user" },
    });
  } catch (e) {
    console.error(`[build/abort] failed to emit summary event for ${job.id}:`, e);
  }

  return NextResponse.json({
    job: { ...job, status: "aborted", error_message: "Aborted by user" },
    message: "Abort requested.",
  });
}
