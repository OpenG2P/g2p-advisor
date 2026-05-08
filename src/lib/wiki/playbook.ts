/**
 * Parse the Registry use-case-implementation playbook into structured Discovery
 * items. Per CLAUDE.md (wiki schema), each item is identified by an H4 heading
 * and has a fixed set of bullet fields (Ask, Why, Required, Type, optional
 * Affects, Follow-ups, Validation, Examples).
 *
 * The parser is deliberately tolerant: gitbook-style nesting (`*` vs `-`,
 * extra blank lines, escaped underscores in headings) is normalised before
 * extraction. Items it can't parse are reported but don't fail the run.
 */

export interface DiscoveryItem {
  id: string;
  ask: string;
  why: string;
  required: string;
  type: string;
  affects?: string;
  followUps?: string;
  validation?: string;
  examples?: string;
}

export interface PhaseSpec {
  phase: number;
  title: string;
  purpose: string;
  enterWhen: string;
  exitWhen: string;
  discovery: DiscoveryItem[];
  /**
   * Ordered list of Activity names extracted from the phase's `### Activities`
   * section. The orchestrator uses this list as the authoritative ordering
   * to drive the build — so reordering Activities in the playbook reorders
   * them in the build, no code change required.
   *
   * Format: each `#### N. <activity_name>` heading produces an entry. The
   * leading number is stripped; the bare snake_case identifier is what
   * the orchestrator dispatches on (e.g. "compile_extension").
   */
  activities: string[];
}

const PHASE_HEADER_RE = /^## Phase (\d+):\s*(.+?)$/m;

/** Strip gitbook's escape backslashes from snake_case headings (`item\_id`). */
function unescape(text: string): string {
  return text.replace(/\\_/g, "_");
}

/**
 * Split the document into per-phase sections. We slice on `## Phase N:` and
 * keep what follows up to the next phase header (or end of document).
 */
function sliceIntoPhases(text: string): { phase: number; title: string; body: string }[] {
  const out: { phase: number; title: string; body: string }[] = [];
  const re = /^## Phase (\d+):\s*(.+?)\s*$/gm;
  const positions: { phase: number; title: string; start: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    positions.push({ phase: Number(m[1]), title: m[2].trim(), start: m.index });
  }
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    const end = i + 1 < positions.length ? positions[i + 1].start : text.length;
    out.push({ phase: p.phase, title: p.title, body: text.slice(p.start, end) });
  }
  return out;
}

function extractAfterHeader(body: string, header: string): string {
  const re = new RegExp(`^###\\s+${header}\\s*$`, "im");
  const m = body.match(re);
  if (!m || m.index === undefined) return "";
  const after = body.slice(m.index + m[0].length);
  // Stop at next ### or end
  const nextHeader = after.search(/^###\s+/m);
  const slice = nextHeader >= 0 ? after.slice(0, nextHeader) : after;
  return slice.trim();
}

/**
 * Parse Discovery items from a phase body. Each item starts with `#### <id>`,
 * followed by a bullet list of fields. The parser stops when it hits the next
 * ### header (e.g., "### Activities") or another #### that doesn't follow the
 * expected schema.
 */
function parseDiscoveryItems(phaseBody: string): DiscoveryItem[] {
  const discoverySection = extractAfterHeader(phaseBody, "Discovery items");
  if (!discoverySection) return [];

  const items: DiscoveryItem[] = [];
  const itemRe = /^####\s+([^\n]+?)\s*$/gm;
  const positions: { id: string; start: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(discoverySection)) !== null) {
    const id = unescape(m[1].trim());
    // Skip non-id headers like "Project context" if any sneak in (shouldn't,
    // we use bold labels for those, but be defensive).
    if (!/^[a-z0-9_]+$/.test(id)) continue;
    positions.push({ id, start: m.index });
  }

  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    const end = i + 1 < positions.length ? positions[i + 1].start : discoverySection.length;
    const block = discoverySection.slice(p.start, end);
    items.push(parseOneItem(p.id, block));
  }

  return items;
}

function readField(block: string, label: string): string | undefined {
  const re = new RegExp(`^[*-]\\s+\\*\\*${label}:?\\*\\*\\s*([\\s\\S]*?)(?=(?:^[*-]\\s+\\*\\*\\w)|^\\s*$)`, "im");
  const m = block.match(re);
  if (!m) return undefined;
  return m[1].trim().replace(/\s+/g, " ");
}

function parseOneItem(id: string, block: string): DiscoveryItem {
  return {
    id,
    ask: readField(block, "Ask") ?? "",
    why: readField(block, "Why") ?? "",
    required: readField(block, "Required") ?? "yes",
    type: readField(block, "Type") ?? "text",
    affects: readField(block, "Affects"),
    followUps: readField(block, "Follow-ups"),
    validation: readField(block, "Validation"),
    examples: readField(block, "Examples"),
  };
}

/**
 * Slice the playbook to a single phase's section. Returns "## Phase N:"
 * onward up to (but not including) "## Phase N+1:". Falls back to the full
 * document if the phase header isn't found.
 *
 * Used by phase walkthrough services to restrict the playbook context they
 * pass to the LLM — keeps Phase 1 chat from leaking Phase 2 Discovery items
 * (and vice versa) just because the model can see them in the prompt.
 */
export function sliceByPhaseHeader(text: string, phase: number): string {
  const startRe = new RegExp(`^## Phase ${phase}:`, "m");
  const start = text.match(startRe);
  if (!start || start.index === undefined) return text;
  const after = text.slice(start.index);
  const nextRe = new RegExp(`^## Phase ${phase + 1}:`, "m");
  const next = after.match(nextRe);
  if (!next || next.index === undefined) return after;
  return after.slice(0, next.index);
}

/**
 * Pull the ordered list of Activity names from the `### Activities` section.
 * Each Activity is identified by an `#### N. <activity_name>` heading.
 * Returns the snake_case identifiers in document order. Empty array if no
 * Activities section is present.
 */
function parseActivityNames(phaseBody: string): string[] {
  const section = extractAfterHeader(phaseBody, "Activities");
  if (!section) return [];
  const out: string[] = [];
  const re = /^####\s+\d+\.\s*([a-z][a-z0-9_]*)\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(section)) !== null) out.push(m[1]);
  return out;
}

export function parsePlaybook(markdown: string): PhaseSpec[] {
  const phases = sliceIntoPhases(markdown);
  return phases.map((p) => {
    const purposeBody = extractAfterHeader(p.body, "Purpose");
    const enterExitBody = extractAfterHeader(p.body, "Enter / Exit");
    const enter = enterExitBody.match(/Enter when:\*\*\s*([^\n]+)/);
    const exit = enterExitBody.match(/Exit when:\*\*\s*([^\n]+)/);
    return {
      phase: p.phase,
      title: p.title,
      purpose: purposeBody.split("\n\n")[0]?.trim() ?? "",
      enterWhen: enter?.[1]?.trim() ?? "",
      exitWhen: exit?.[1]?.trim() ?? "",
      discovery: parseDiscoveryItems(p.body),
      activities: parseActivityNames(p.body),
    };
  });
}
