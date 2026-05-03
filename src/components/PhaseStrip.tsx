/**
 * Five-phase progress strip across the top of a project view. Current phase
 * is highlighted in brand yellow; completed phases get a checkmark; future
 * phases stay muted.
 */

const PHASES = [
  { n: 1, name: "Requirements" },
  { n: 2, name: "Build" },
  { n: 3, name: "Sandbox" },
  { n: 4, name: "Pilot" },
  { n: 5, name: "Full Rollout" },
];

export function PhaseStrip({ currentPhase }: { currentPhase: number }): JSX.Element {
  return (
    <div className="flex items-stretch overflow-hidden rounded-md border border-brand-grey bg-white">
      {PHASES.map((p, idx) => {
        const isPast = p.n < currentPhase;
        const isCurrent = p.n === currentPhase;
        const isFuture = p.n > currentPhase;
        const bg = isCurrent
          ? "bg-brand-yellow text-brand-black"
          : isPast
            ? "bg-brand-grey-light text-brand-black/70"
            : "bg-white text-brand-black/40";
        const sep = idx < PHASES.length - 1 ? "border-r border-brand-grey" : "";
        return (
          <div key={p.n} className={`flex-1 px-3 py-2 text-center text-sm ${bg} ${sep}`}>
            <div className="text-[11px] uppercase tracking-wide opacity-70">Phase {p.n}</div>
            <div className="font-medium">
              {isPast ? "✓ " : ""}
              {p.name}
              {isFuture ? " (stub)" : ""}
            </div>
          </div>
        );
      })}
    </div>
  );
}
