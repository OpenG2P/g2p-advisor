"use client";

import { useState } from "react";
import type { ProjectDTO } from "@/lib/types";
import { ChatBox } from "@/components/ChatBox";
import { PhaseStrip } from "@/components/PhaseStrip";
import { WorkingCasePanel } from "@/components/WorkingCasePanel";

export function ProjectView({ project }: { project: ProjectDTO }): JSX.Element {
  const [workingCase, setWorkingCase] = useState<Record<string, unknown>>(
    project.working_case ?? {},
  );
  const [phase, setPhase] = useState<number>(project.current_phase);

  const isPhase1 = phase === 1;

  return (
    <section className="flex flex-1 flex-col overflow-hidden bg-brand-grey-light">
      <div className="border-b border-brand-grey bg-white px-6 py-3">
        <h1 className="font-slab text-lg font-semibold">{project.name}</h1>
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
              onWorkingCaseUpdate={(key, value) =>
                setWorkingCase((prev) => ({ ...prev, [key]: value }))
              }
              onPhaseComplete={(p) => setPhase(p + 1)}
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
