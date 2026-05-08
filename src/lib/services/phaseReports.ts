/**
 * Persistence for APPROVED phase reports.
 *
 * Only ever called after the implementer explicitly signs off on a phase
 * report. Each call writes a versioned markdown file to disk; the runtime
 * never saves drafts. The version number auto-increments per (project, phase).
 *
 * File layout:
 *   <PHASE_REPORTS_PATH>/<project-slug>-<short-uuid>/phase-<n>-v<seq>-<iso>.md
 *
 * Defaults to `<repo-root>/phase-reports/`. Override with PHASE_REPORTS_PATH
 * env var. Files are plain markdown with YAML frontmatter so they're directly
 * readable in any editor.
 */

import "server-only";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface SavePhaseReportArgs {
  projectId: string;
  projectName: string;
  phase: number;
  /** Full markdown body of the approved Requirements Analysis Report. */
  content: string;
  /** Email or display name of the user who approved this version. */
  approvedBy?: string;
}

export interface SavedPhaseReport {
  path: string;
  version: number;
  approvedAt: string;
}

function reportsBasePath(): string {
  if (process.env.PHASE_REPORTS_PATH) return process.env.PHASE_REPORTS_PATH;
  return resolve(process.cwd(), "phase-reports");
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]+/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 30) || "project"
  );
}

function projectDirName(projectId: string, projectName: string): string {
  // Slug for human readability + first 6 chars of UUID for uniqueness.
  const shortId = projectId.replace(/-/g, "").slice(0, 6);
  return `${slugify(projectName)}-${shortId}`;
}

async function nextVersion(dir: string, phase: number): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 1;
  }
  const re = new RegExp(`^phase-${phase}-v(\\d+)-`);
  let max = 0;
  for (const name of entries) {
    const m = re.exec(name);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > max) max = n;
    }
  }
  return max + 1;
}

const PHASE_TITLES: Record<number, string> = {
  1: "Requirements Analysis Report",
  2: "Build Report",
  3: "Sandbox Report",
  4: "Pilot Report",
  5: "Full Rollout Report",
};

function buildFile(args: {
  projectId: string;
  projectName: string;
  phase: number;
  version: number;
  approvedAt: string;
  approvedBy?: string;
  content: string;
}): string {
  const title = PHASE_TITLES[args.phase] ?? `Phase ${args.phase} Report`;
  const fm = [
    "---",
    `project_id: ${args.projectId}`,
    `project_name: ${JSON.stringify(args.projectName)}`,
    `phase: ${args.phase}`,
    `version: ${args.version}`,
    `approved_at: ${args.approvedAt}`,
    args.approvedBy ? `approved_by: ${JSON.stringify(args.approvedBy)}` : null,
    "---",
    "",
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
  const header = `# ${title} — ${args.projectName}\n\n*Phase ${args.phase} — Approved version ${args.version} — ${args.approvedAt}*\n\n---\n\n`;
  return fm + header + args.content.trimEnd() + "\n";
}

/**
 * How many approved phase report files exist for a given (project, phase).
 * Used by the Phase 1 prompt to distinguish "Phase 1 genuinely approved
 * (report saved)" from "current_phase advanced but no report on disk".
 */
export async function countApprovedReports(
  projectId: string,
  projectName: string,
  phase: number,
): Promise<number> {
  const dir = join(reportsBasePath(), projectDirName(projectId, projectName));
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  const re = new RegExp(`^phase-${phase}-v(\\d+)-`);
  return entries.filter((name) => re.test(name)).length;
}

export async function savePhaseReport(args: SavePhaseReportArgs): Promise<SavedPhaseReport> {
  const base = reportsBasePath();
  const projectDir = join(base, projectDirName(args.projectId, args.projectName));
  await mkdir(projectDir, { recursive: true });

  const version = await nextVersion(projectDir, args.phase);
  const approvedAt = new Date().toISOString();
  const safeStamp = approvedAt.replace(/[:.]/g, "-");
  const fileName = `phase-${args.phase}-v${version}-${safeStamp}.md`;
  const filePath = join(projectDir, fileName);

  const body = buildFile({
    projectId: args.projectId,
    projectName: args.projectName,
    phase: args.phase,
    version,
    approvedAt,
    approvedBy: args.approvedBy,
    content: args.content,
  });

  await writeFile(filePath, body, "utf8");
  console.log(
    `[phaseReports] saved approved phase ${args.phase} v${version} for project ${args.projectId} → ${filePath}`,
  );
  return { path: filePath, version, approvedAt };
}
