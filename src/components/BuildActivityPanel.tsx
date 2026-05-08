"use client";

/**
 * Phase 2 Build Activity Panel — terminal-style live log of the build
 * orchestrator's progress.
 *
 * Subscribes to /api/projects/<id>/build/events (SSE), renders each event
 * as a coloured line, and lets the user trigger a fresh build from the same
 * panel. The orchestrator emits step_start / step_done / step_fail / log /
 * summary events; we colour them and render the active step prominently.
 *
 * Reconnect after a network blip is automatic — we remember the last seen
 * event id and resume with `?since_id=N`. The orchestrator's events are
 * append-only so replay is safe.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Play, Loader2, CheckCircle2, XCircle, Square } from "lucide-react";

type EventKind = "step_start" | "step_done" | "step_fail" | "log" | "summary";
type JobStatus = "running" | "succeeded" | "failed" | "aborted";

interface BuildEvent {
  id: number;
  kind: EventKind;
  step: string | null;
  message: string;
  data: Record<string, unknown> | null;
  created_at: string;
}

interface BuildJob {
  id: string;
  status: JobStatus;
  current_step: string | null;
  error_message: string | null;
  artifacts: Record<string, unknown>;
  started_at: string;
  completed_at: string | null;
}

interface MissingInput {
  key: string;
  hint: string;
}

interface Props {
  projectId: string;
  /** Optional: hide the "Start build" button when caller wants to gate manually. */
  canStart?: boolean;
}

export function BuildActivityPanel({ projectId, canStart = true }: Props): JSX.Element {
  const [job, setJob] = useState<BuildJob | null>(null);
  const [events, setEvents] = useState<BuildEvent[]>([]);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [missing, setMissing] = useState<MissingInput[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Preflight: are all required Phase 2 inputs recorded in working_case?
  // If not, the Start button is disabled and the missing list is shown.
  const [preflightReady, setPreflightReady] = useState<boolean | null>(null);
  const lastIdRef = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to the bottom whenever new events land.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [events.length]);

  const fetchCurrentJob = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}/build`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        job: BuildJob | null;
        preflight?: { ready: boolean; missing: MissingInput[] };
      };
      setJob(data.job);
      if (data.preflight) {
        setPreflightReady(data.preflight.ready);
        // Only auto-show the missing list if the user hasn't already
        // dismissed it via clicking Start (which sets `missing` from the
        // POST 422). Otherwise let the chat-side guidance handle it.
        if (!data.preflight.ready && missing === null) {
          setMissing(data.preflight.missing);
        } else if (data.preflight.ready) {
          setMissing(null);
        }
      }
    } catch {
      // ignore — the SSE stream is the live source.
    }
  }, [projectId, missing]);

  useEffect(() => {
    void fetchCurrentJob();
  }, [fetchCurrentJob]);

  // Re-poll preflight every 5s while inputs aren't ready, so when the chat
  // captures the last required Discovery item the Start button enables
  // without the user having to reload the page.
  useEffect(() => {
    if (preflightReady === true) return;
    const id = setInterval(() => void fetchCurrentJob(), 5_000);
    return () => clearInterval(id);
  }, [preflightReady, fetchCurrentJob]);

  // SSE subscription — re-opens whenever job.id changes (i.e. on a fresh start).
  useEffect(() => {
    if (!job) return;
    const url = `/api/projects/${projectId}/build/events?since_id=${lastIdRef.current}`;
    const es = new EventSource(url);

    es.addEventListener("hello", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as Pick<
          BuildJob,
          "status" | "current_step"
        > & { job_id: string };
        setJob((prev) => (prev ? { ...prev, status: data.status, current_step: data.current_step } : prev));
      } catch {}
    });

    es.addEventListener("event", (ev) => {
      try {
        const evt = JSON.parse((ev as MessageEvent).data) as BuildEvent;
        lastIdRef.current = Math.max(lastIdRef.current, evt.id);
        setEvents((prev) => [...prev, evt]);
        if (evt.kind === "step_start") {
          setJob((prev) => (prev ? { ...prev, current_step: evt.step ?? prev.current_step } : prev));
        }
      } catch {}
    });

    es.addEventListener("close", () => {
      es.close();
      void fetchCurrentJob();
    });

    es.onerror = () => {
      // EventSource auto-reconnects; if the server closed cleanly the close
      // listener already fired. Treat onerror as a no-op so we don't spam.
    };

    return () => {
      es.close();
    };
  }, [job?.id, projectId, fetchCurrentJob]);

  async function handleStop(): Promise<void> {
    setStopping(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/build/abort`, { method: "POST" });
      const data = (await res.json()) as { job?: BuildJob; message?: string; error?: string };
      if (!res.ok) {
        setError(data.message ?? data.error ?? `Stop failed (HTTP ${res.status})`);
        return;
      }
      if (data.job) setJob(data.job);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStopping(false);
    }
  }

  async function handleStart(): Promise<void> {
    setStarting(true);
    setMissing(null);
    setError(null);
    setEvents([]);
    lastIdRef.current = 0;
    try {
      const res = await fetch(`/api/projects/${projectId}/build`, { method: "POST" });
      const data = (await res.json()) as {
        job?: BuildJob;
        error?: string;
        missing?: MissingInput[];
        message?: string;
      };
      if (!res.ok) {
        if (data.error === "missing_inputs" && data.missing) {
          setMissing(data.missing);
        } else {
          setError(data.message ?? `Start failed (HTTP ${res.status})`);
        }
        return;
      }
      if (data.job) setJob(data.job);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  }

  const isRunning = job?.status === "running";
  const isTerminal = job && job.status !== "running";

  return (
    <div className="flex h-full flex-col bg-white">
      <div className="flex items-center justify-between border-b border-brand-grey px-4 py-2">
        <div className="flex items-center gap-2">
          <span className="font-slab text-sm font-semibold text-brand-black">Build activity</span>
          <StatusBadge job={job} />
          {job?.current_step && isRunning ? (
            <span className="text-xs text-brand-black/60">
              · current step: <span className="font-mono">{job.current_step}</span>
            </span>
          ) : null}
        </div>
        {canStart ? (
          <div className="flex items-center gap-2">
            {isRunning ? (
              <button
                onClick={() => void handleStop()}
                disabled={stopping}
                className="flex items-center gap-1.5 rounded border border-red-500 bg-white px-3 py-1 text-xs text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                title="Abort the running build. The current step finishes naturally; the next step won't start."
              >
                {stopping ? <Loader2 size={12} className="animate-spin" /> : <Square size={12} />}
                {stopping ? "Stopping…" : "Stop"}
              </button>
            ) : null}
            <button
              onClick={() => void handleStart()}
              disabled={starting || isRunning || stopping || preflightReady === false}
              title={
                preflightReady === false
                  ? "Required Phase 2 inputs are missing — see the list below."
                  : undefined
              }
              className="flex items-center gap-1.5 rounded border border-brand-blue bg-brand-blue px-3 py-1 text-xs text-white hover:bg-brand-blue/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {starting || isRunning ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
              {isRunning ? "Building…" : starting ? "Starting…" : isTerminal ? "Re-run build" : "Start build"}
            </button>
          </div>
        ) : null}
      </div>

      {missing ? (
        <div className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <p className="font-medium">Build cannot start — missing or invalid inputs:</p>
          <ul className="mt-1 ml-4 list-disc space-y-0.5">
            {missing.map((m) => (
              <li key={m.key}>
                <span className="font-mono">{m.key}</span>: {m.hint}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-amber-900/80">
            Switch to Phase 1 (or revisit the Phase 2 chat) and record the missing answers.
          </p>
        </div>
      ) : null}

      {error ? (
        <div className="border-b border-red-300 bg-red-50 px-4 py-2 text-xs text-red-900">{error}</div>
      ) : null}

      <div
        ref={containerRef}
        className="flex-1 overflow-y-auto bg-[#0e1116] px-4 py-3 font-mono text-[12px] leading-[1.5] text-[#e6edf3]"
      >
        {events.length === 0 ? (
          <p className="text-[#7d8590]">
            {job
              ? "Waiting for events…"
              : "No build has run yet. Click Start build to kick off Phase 2 — the orchestrator will create the GitLab repos, generate the customised registry, build images via CI, and run smoke tests."}
          </p>
        ) : (
          events.map((e) => <EventLine key={e.id} event={e} />)
        )}
      </div>

      {job?.status === "failed" && job.error_message ? (
        <div className="border-t border-red-300 bg-red-50 px-4 py-2 text-xs text-red-900">
          <span className="font-medium">Failed:</span> {job.error_message}
        </div>
      ) : null}
      {job?.status === "succeeded" ? (
        <div className="border-t border-emerald-300 bg-emerald-50 px-4 py-2 text-xs text-emerald-900">
          <span className="font-medium">Build succeeded.</span> Inspect artefacts in the Build Report.
        </div>
      ) : null}
    </div>
  );
}

function StatusBadge({ job }: { job: BuildJob | null }): JSX.Element | null {
  if (!job) return null;
  const map: Record<JobStatus, { label: string; cls: string }> = {
    running: { label: "running", cls: "bg-amber-100 text-amber-900 border-amber-300" },
    succeeded: { label: "succeeded", cls: "bg-emerald-100 text-emerald-900 border-emerald-300" },
    failed: { label: "failed", cls: "bg-red-100 text-red-900 border-red-300" },
    aborted: { label: "aborted", cls: "bg-brand-grey-light text-brand-black/70 border-brand-grey" },
  };
  const { label, cls } = map[job.status];
  return <span className={`rounded border px-1.5 py-0.5 text-[10px] uppercase tracking-wide ${cls}`}>{label}</span>;
}

const KIND_ICON: Record<EventKind, JSX.Element | null> = {
  step_start: <span className="mr-1.5 text-[#79c0ff]">▸</span>,
  step_done: <CheckCircle2 size={12} className="mr-1.5 inline text-[#3fb950]" />,
  step_fail: <XCircle size={12} className="mr-1.5 inline text-[#f85149]" />,
  log: <span className="mr-1.5 text-[#7d8590]">·</span>,
  summary: <span className="mr-1.5 text-[#d2a8ff]">◆</span>,
};

const KIND_COLOR: Record<EventKind, string> = {
  step_start: "text-[#79c0ff]",
  step_done: "text-[#3fb950]",
  step_fail: "text-[#f85149]",
  log: "text-[#e6edf3]",
  summary: "text-[#d2a8ff]",
};

function EventLine({ event }: { event: BuildEvent }): JSX.Element {
  const time = new Date(event.created_at).toLocaleTimeString();
  return (
    <div className={`whitespace-pre-wrap ${KIND_COLOR[event.kind]}`}>
      <span className="mr-2 text-[#7d8590]">[{time}]</span>
      {KIND_ICON[event.kind]}
      <span>{event.message}</span>
    </div>
  );
}
