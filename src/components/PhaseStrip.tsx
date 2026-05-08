/**
 * Five-phase progress strip across the top of a project view.
 *
 * Two distinct values:
 *   - currentPhase: the project's progress phase (from DB)
 *   - viewedPhase:  which phase the user is currently looking at (UI state)
 *
 * A tile is clickable when:
 *   (a) the project has reached this phase (p.n ≤ currentPhase), AND
 *   (b) the phase has a walkthrough implementation (IMPLEMENTED_PHASES below).
 *
 * v0.x ships Phase 1 (Requirements) + Phase 2 (Build). Phases 3-5 are
 * documented in the playbook but not yet wired into the Advisor — clicking
 * them would land on a no-op view, so they stay disabled even if a project's
 * current_phase has advanced past 2.
 */

const PHASES = [
  { n: 1, name: "Requirements" },
  { n: 2, name: "Build" },
  { n: 3, name: "Sandbox" },
  { n: 4, name: "Pilot" },
  { n: 5, name: "Full Rollout" },
];

const IMPLEMENTED_PHASES = new Set([1, 2]);

export interface PhaseStripProps {
  currentPhase: number;
  viewedPhase?: number;
  onSelectPhase?: (phase: number) => void;
}

export function PhaseStrip({
  currentPhase,
  viewedPhase = currentPhase,
  onSelectPhase,
}: PhaseStripProps): JSX.Element {
  return (
    <div className="flex items-stretch overflow-hidden rounded-md border border-brand-grey bg-white">
      {PHASES.map((p, idx) => {
        const isCompleted = p.n < currentPhase;
        const isAtProgress = p.n === currentPhase;
        const isFuture = p.n > currentPhase;
        const isImplemented = IMPLEMENTED_PHASES.has(p.n);
        const isViewed = p.n === viewedPhase;
        const isClickable = !isFuture && isImplemented && !!onSelectPhase;

        // Background priority: viewed > completed > current > unimplemented > future
        const bg = isViewed
          ? "bg-brand-yellow text-brand-black"
          : isAtProgress && isImplemented
            ? "bg-brand-yellow/30 text-brand-black"
            : isCompleted
              ? "bg-brand-grey-light text-brand-black/80"
              : "bg-white text-brand-black/40";
        const sep = idx < PHASES.length - 1 ? "border-r border-brand-grey" : "";
        const cursor = isClickable
          ? "cursor-pointer hover:brightness-95"
          : "cursor-not-allowed";

        const stubLabel = !isImplemented ? " (coming soon)" : "";

        const content = (
          <>
            <div className="text-[11px] uppercase tracking-wide opacity-70">Phase {p.n}</div>
            <div className="font-medium">
              {isCompleted ? "✓ " : ""}
              {p.name}
              {stubLabel}
            </div>
          </>
        );

        const disabledTitle = !isImplemented
          ? "Phase walkthrough not yet implemented in v0.x"
          : isFuture
            ? "Future phase — not yet reached"
            : undefined;

        const className = `flex-1 px-3 py-2 text-center text-sm transition-[filter] ${bg} ${sep} ${cursor}`;
        return isClickable ? (
          <button
            key={p.n}
            type="button"
            onClick={() => onSelectPhase!(p.n)}
            className={className}
            aria-pressed={isViewed}
            aria-label={`View Phase ${p.n} — ${p.name}${
              isCompleted ? " (completed)" : isAtProgress ? " (current)" : ""
            }`}
          >
            {content}
          </button>
        ) : (
          <div
            key={p.n}
            className={className}
            aria-disabled={true}
            title={disabledTitle}
          >
            {content}
          </div>
        );
      })}
    </div>
  );
}
