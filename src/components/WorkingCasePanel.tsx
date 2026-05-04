"use client";

/**
 * Right-hand panel showing the structured facts the advisor has captured so
 * far in this project. Updates live as the assistant emits working_case_update
 * SSE events. Scrolls vertically when the list grows past the viewport.
 *
 * Magenta accent on the header bar is from the OpenG2P brand palette
 * (used sparingly per guidelines).
 */
export function WorkingCasePanel({
  workingCase,
}: {
  workingCase: Record<string, unknown>;
}): JSX.Element {
  const entries = Object.entries(workingCase);

  return (
    <aside className="flex h-full w-80 flex-col border-l border-brand-grey bg-white">
      <div className="border-b-2 border-brand-magenta px-4 py-3">
        <h2 className="font-slab text-sm font-semibold uppercase tracking-wide text-brand-magenta">
          Working case
        </h2>
        <p className="mt-1 text-xs text-brand-black/60">
          Facts captured so far. Updates live as you answer.
        </p>
      </div>
      <div className="flex-1 overflow-y-auto p-3">
        {entries.length === 0 ? (
          <p className="text-sm text-brand-black/50">No facts captured yet.</p>
        ) : (
          <dl className="space-y-3">
            {entries.map(([k, v]) => (
              <div
                key={k}
                className="rounded border border-brand-grey-light bg-brand-grey-light/50 p-2"
              >
                <dt className="font-mono text-[11px] uppercase tracking-wide text-brand-black/60">
                  {k}
                </dt>
                <dd className="mt-1 break-words text-sm text-brand-black">
                  {formatValue(v)}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </aside>
  );
}

function formatValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v, null, 2);
}
