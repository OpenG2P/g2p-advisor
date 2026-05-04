"use client";

import { useState } from "react";
import { Trash2 } from "lucide-react";
import type { ProjectDTO } from "@/lib/types";
import { ChatBox } from "@/components/ChatBox";
import { PhaseStrip } from "@/components/PhaseStrip";
import { WorkingCasePanel } from "@/components/WorkingCasePanel";

export function ProjectView({ project }: { project: ProjectDTO }): JSX.Element {
  const [workingCase, setWorkingCase] = useState<Record<string, unknown>>(
    project.working_case ?? {},
  );
  const [phase, setPhase] = useState<number>(project.current_phase);
  const [deleting, setDeleting] = useState(false);

  const isPhase1 = phase === 1;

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
      // Navigate away; the sidebar list will refresh on the new page mount.
      // window.location is used (rather than router.push) to force a full
      // reload so the sidebar's client-side cache is dropped too.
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
          <h1 className="font-slab text-lg font-semibold">{project.name}</h1>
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
          <PhaseStrip currentPhase={phase} />
        </div>
      </div>

      <div className="flex flex-1 overflow-hidden">
        <div className="flex flex-1 flex-col overflow-hidden">
          {isPhase1 ? (
            <ChatBox
              endpoint={`/api/projects/${project.id}/messages`}
              placeholder="Answer the advisor's question, or ask a clarification…"
              accent="yellow"
              kickoffOnEmpty
              onWorkingCaseUpdate={(key, value) =>
                setWorkingCase((prev) => ({ ...prev, [key]: value }))
              }
              onPhaseComplete={(p) => setPhase(p + 1)}
              uploadEndpoint={`/api/projects/${project.id}/upload`}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center p-8 text-center">
              <div className="max-w-md">
                <h2 className="font-slab text-xl font-semibold text-brand-black">
                  Phase {phase} walkthrough — coming soon
                </h2>
                <p className="mt-2 text-sm text-brand-black/70">
                  v0.1 ships Phase 1 (Requirements Analysis) only. Phases 2–5 are stubbed
                  in the UI but their walkthrough flows are not yet implemented.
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
