"use client";

import { useEffect, useState } from "react";
import { Check, Copy, Download, Trash2 } from "lucide-react";
import type { ProjectDTO } from "@/lib/types";
import { ChatBox } from "@/components/ChatBox";
import { PhaseStrip } from "@/components/PhaseStrip";
import { WorkingCasePanel } from "@/components/WorkingCasePanel";
import { BuildActivityPanel } from "@/components/BuildActivityPanel";

interface ReportEntry {
  phase: number;
  version: number;
  approvedAt: string;
  fileName: string;
  downloadUrl: string;
}

const PHASE_REPORT_NAMES: Record<number, string> = {
  1: "Requirements Analysis Report",
  2: "Build Report",
  3: "Sandbox Report",
  4: "Pilot Report",
  5: "Full Rollout Report",
};

export function ProjectView({ project }: { project: ProjectDTO }): JSX.Element {
  const [workingCase, setWorkingCase] = useState<Record<string, unknown>>(
    project.working_case ?? {},
  );
  // Project's progress phase (advances on phase_complete; never goes backward
  // unless re-approval flips current_phase to a higher number again).
  const [progressPhase, setProgressPhase] = useState<number>(project.current_phase);
  // Which phase the user is currently looking at (UI navigation only).
  // Defaults to current progress; can be moved to any phase ≤ progressPhase.
  const [viewedPhase, setViewedPhase] = useState<number>(project.current_phase);
  const [reports, setReports] = useState<ReportEntry[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [idCopied, setIdCopied] = useState(false);

  // Fetch the list of approved reports on mount and whenever phase advances
  // (a fresh approval may have produced a new versioned report).
  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch(`/api/projects/${project.id}/phase-reports`);
        if (!res.ok) return;
        const data = (await res.json()) as { reports?: ReportEntry[] };
        setReports(data.reports ?? []);
      } catch {
        // Best-effort; silent failure is fine for this read-only listing.
      }
    })();
  }, [project.id, progressPhase]);

  const reportsForViewedPhase = reports.filter((r) => r.phase === viewedPhase);
  const isPhase1Viewed = viewedPhase === 1;
  const isPhase2Viewed = viewedPhase === 2;

  async function handleDelete(): Promise<void> {
    const confirmed = window.confirm(
      `Permanently delete the project "${project.name}"?\n\n` +
        `This will remove the project, all chat messages, all captured facts ` +
        `(working case), and any phase reports. This cannot be undone.`,
    );
    if (!confirmed) return;

    setDeleting(true);
    try {
      const res = await fetch(`/api/projects/${project.id}`, { method: "DELETE" });
      if (!res.ok && res.status !== 204) {
        const body = await res.text();
        alert(`Delete failed: HTTP ${res.status}. ${body}`);
        setDeleting(false);
        return;
      }
      window.location.href = "/projects";
    } catch (e) {
      alert(`Delete failed: ${(e as Error).message}`);
      setDeleting(false);
    }
  }

  return (
    <section className="flex flex-1 flex-col overflow-hidden bg-brand-grey-light">
      <div className="border-b border-brand-grey bg-white px-6 py-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <h1 className="font-slab text-lg font-semibold">{project.name}</h1>
            <button
              onClick={() => {
                void navigator.clipboard.writeText(project.id);
                setIdCopied(true);
                setTimeout(() => setIdCopied(false), 1500);
              }}
              title={`Click to copy project ID\n${project.id}`}
              className="flex items-center gap-1 rounded border border-brand-grey bg-brand-grey-light px-2 py-0.5 font-mono text-[11px] text-brand-black/70 hover:border-brand-blue hover:bg-brand-blue/5 hover:text-brand-blue"
            >
              <span>id:&nbsp;{project.id.slice(0, 8)}…</span>
              {idCopied ? (
                <Check size={11} className="text-emerald-600" />
              ) : (
                <Copy size={11} />
              )}
            </button>
          </div>
          <button
            onClick={() => void handleDelete()}
            disabled={deleting}
            className="flex items-center gap-1.5 rounded border border-brand-grey px-2.5 py-1 text-xs text-brand-black/70 hover:border-red-400 hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
            title="Permanently delete this project"
          >
            <Trash2 size={14} />
            {deleting ? "Deleting…" : "Delete project"}
          </button>
        </div>
        <div className="mt-2">
          <PhaseStrip
            currentPhase={progressPhase}
            viewedPhase={viewedPhase}
            onSelectPhase={setViewedPhase}
          />
        </div>
        {reportsForViewedPhase.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded border border-brand-grey bg-brand-grey-light px-3 py-2 text-xs text-brand-black/80">
            <span className="font-medium">
              Approved {PHASE_REPORT_NAMES[viewedPhase] ?? `Phase ${viewedPhase} Report`}:
            </span>
            {reportsForViewedPhase.map((r) => (
              <a
                key={r.fileName}
                href={r.downloadUrl}
                download={r.fileName}
                title={`Approved ${new Date(r.approvedAt).toLocaleString()}`}
                className="inline-flex items-center gap-1 rounded border border-brand-grey bg-white px-2 py-0.5 text-brand-blue hover:border-brand-blue hover:bg-brand-blue/5"
              >
                <Download size={12} />
                v{r.version}
              </a>
            ))}
            {viewedPhase < progressPhase ? (
              <span className="ml-2 text-brand-black/60">
                Editing Phase {viewedPhase} answers will require re-approval and a new version.
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex flex-1 overflow-hidden">
        <div className="flex flex-1 flex-col overflow-hidden">
          {isPhase1Viewed ? (
            <ChatBox
              endpoint={`/api/projects/${project.id}/messages`}
              placeholder="Answer the advisor's question, or ask a clarification…"
              accent="yellow"
              kickoffOnEmpty
              bodyExtras={{ phase: 1 }}
              onWorkingCaseUpdate={(key, value) =>
                setWorkingCase((prev) => ({ ...prev, [key]: value }))
              }
              onPhaseComplete={(p) => setProgressPhase((cur) => Math.max(cur, p + 1))}
              uploadEndpoint={`/api/projects/${project.id}/upload`}
            />
          ) : isPhase2Viewed ? (
            <div className="flex flex-1 overflow-hidden">
              <div className="flex flex-1 flex-col overflow-hidden border-r border-brand-grey">
                <ChatBox
                  endpoint={`/api/projects/${project.id}/messages`}
                  placeholder="Answer build questions, paste an error, or ask for clarification…"
                  accent="orange"
                  kickoffOnEmpty
                  bodyExtras={{ phase: 2 }}
                  onWorkingCaseUpdate={(key, value) =>
                    setWorkingCase((prev) => ({ ...prev, [key]: value }))
                  }
                  onPhaseComplete={(p) => setProgressPhase((cur) => Math.max(cur, p + 1))}
                />
              </div>
              <div className="flex w-[55%] flex-col overflow-hidden">
                <BuildActivityPanel projectId={project.id} />
              </div>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center p-8 text-center">
              <div className="max-w-md">
                <h2 className="font-slab text-xl font-semibold text-brand-black">
                  Phase {viewedPhase} walkthrough — coming soon
                </h2>
                <p className="mt-2 text-sm text-brand-black/70">
                  v0.2 ships Phase 1 (Requirements Analysis) and Phase 2 (Build).
                  Phases 3–5 are stubbed in the UI.
                </p>
                <p className="mt-3 text-sm text-brand-black/70">
                  Click <span className="font-medium">Phase 1</span> or{" "}
                  <span className="font-medium">Phase 2</span> above to access the
                  walkthroughs at any time.
                </p>
              </div>
            </div>
          )}
        </div>
        <WorkingCasePanel workingCase={workingCase} />
      </div>
    </section>
  );
}
