/**
 * SSE stream of build_job_events for the most recent build job on this
 * project. Replays history from `since_id` (default 0) then subscribes to
 * the in-process event bus for live updates.
 *
 *   GET /api/projects/{id}/build/events?since_id=42  → text/event-stream
 *
 * The Build Activity Panel reconnects after network blips by remembering
 * the last id it saw and passing it as `since_id`. Events are append-only
 * and monotonically id-increasing, so replay is safe.
 */

import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { getProject } from "@/lib/services/projects";
import {
  getBuildJob,
  getCurrentBuildJob,
  listEvents,
  subscribeToEvents,
  type BuildJobEvent,
} from "@/lib/services/buildJobs";

const HEARTBEAT_MS = 15_000;
const POLL_MS = 3_000;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });

  const job = await getCurrentBuildJob(project.id);
  if (!job) return NextResponse.json({ error: "no build job for this project" }, { status: 404 });

  const url = new URL(req.url);
  const sinceId = Number(url.searchParams.get("since_id") ?? 0) || 0;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // Stream already closed by the client.
        }
      };
      const sendComment = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ${text}\n\n`));
        } catch {}
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {}
      };

      send("hello", { job_id: job.id, status: job.status, current_step: job.current_step });

      // Subscribe BEFORE replay so we don't lose events fired between
      // listEvents() returning and the listener being attached. Buffer events
      // that fire during replay; deduplicate them against history afterwards.
      let lastSentId = sinceId;
      const buffered: BuildJobEvent[] = [];
      let replaying = true;
      const unsubscribe = subscribeToEvents(job.id, (event: BuildJobEvent) => {
        if (replaying) {
          buffered.push(event);
          return;
        }
        if (event.id <= lastSentId) return;
        lastSentId = event.id;
        send("event", event);
        if (event.kind === "summary") {
          send("close", { status: "terminal" });
          unsubscribe();
          stop();
          safeClose();
        }
      });

      // Replay history from since_id, then flush buffered live events.
      const history = await listEvents(job.id, sinceId);
      for (const e of history) {
        send("event", e);
        lastSentId = e.id;
      }
      replaying = false;
      for (const e of buffered) {
        if (e.id <= lastSentId) continue;
        lastSentId = e.id;
        send("event", e);
        if (e.kind === "summary") {
          send("close", { status: "terminal" });
          unsubscribe();
          safeClose();
          return;
        }
      }
      buffered.length = 0;

      // Heartbeat every 15s — keeps proxies / EventSource happy and lets the
      // panel detect a dead connection client-side.
      const heartbeat = setInterval(() => sendComment("ping"), HEARTBEAT_MS);

      // Defensive poll: if the orchestrator died silently between row creation
      // and the first event, the bus will never fire. Re-read the row every
      // few seconds; on a terminal status, ship the latest events from the DB
      // and close. This is the safety net for "Waiting for events…" forever.
      const poll = setInterval(async () => {
        try {
          const fresh = await getBuildJob(job.id);
          if (!fresh) return;
          if (fresh.status !== "running") {
            // Drain anything we haven't already sent.
            const tail = await listEvents(job.id, lastSentId);
            for (const e of tail) {
              lastSentId = e.id;
              send("event", e);
            }
            // Synthesise a summary if the orchestrator never emitted one.
            const hasSummary = tail.some((e) => e.kind === "summary");
            if (!hasSummary) {
              send("event", {
                id: lastSentId + 1,
                kind: "summary",
                step: null,
                message: fresh.error_message
                  ? `Build job ended (${fresh.status}): ${fresh.error_message}`
                  : `Build job ended (${fresh.status}).`,
                data: { status: fresh.status, error_message: fresh.error_message },
                created_at: fresh.completed_at ?? new Date().toISOString(),
              });
            }
            send("close", { status: fresh.status });
            stop();
            safeClose();
          }
        } catch (e) {
          console.error(`[build/events] poll failed for job ${job.id}:`, e);
        }
      }, POLL_MS);

      function stop(): void {
        clearInterval(heartbeat);
        clearInterval(poll);
        unsubscribe();
      }

      // If the job was already terminal at connect time, drain & close now.
      if (job.status !== "running") {
        send("close", { status: job.status });
        stop();
        safeClose();
        return;
      }

      // Tear down on client disconnect.
      const onAbort = () => {
        stop();
        safeClose();
      };
      req.signal.addEventListener("abort", onAbort);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
