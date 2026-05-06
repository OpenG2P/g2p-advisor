/**
 * Five-phase progress strip across the top of a project view.
 *
 * Two distinct values:
 *   - currentPhase: the project's progress phase (from DB)
 *   - viewedPhase:  which phase the user is currently looking at (UI state)
 *
 * Tiles are clickable for any phase ≤ currentPhase — that lets the user go
 * back to a completed phase to review the chat history. Future phases are
 * disabled (no content yet).
 */

const PHASES = [
  { n: 1, name: "Requirements" },
  { n: 2, name: "Build" },
  { n: 3, name: "Sandbox" },
  { n: 4, name: "Pilot" },
  { n: 5, name: "Full Rollout" },
];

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
        const isViewed = p.n === viewedPhase;
        const isClickable = !isFuture && !!onSelectPhase;

        // Background priority: viewed > completed > current > future
        const bg = isViewed
          ? "bg-brand-yellow text-brand-black"
          : isAtProgress
            ? "bg-brand-yellow/30 text-brand-black"
            : isCompleted
              ? "bg-brand-grey-light text-brand-black/80"
              : "bg-white text-brand-black/40";
        const sep = idx < PHASES.length - 1 ? "border-r border-brand-grey" : "";
        const cursor = isClickable
          ? "cursor-pointer hover:brightness-95"
          : isFuture
            ? "cursor-not-allowed"
            : "";

        const content = (
          <>
            <div className="text-[11px] uppercase tracking-wide opacity-70">Phase {p.n}</div>
            <div className="font-medium">
              {isCompleted ? "✓ " : ""}
              {p.name}
              {isFuture ? " (stub)" : ""}
            </div>
          </>
        );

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
            aria-disabled={isFuture}
            title={isFuture ? "Future phase — not yet reached" : undefined}
          >
            {content}
          </div>
        );
      })}
    </div>
  );
}
