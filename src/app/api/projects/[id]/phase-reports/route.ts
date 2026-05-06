/**
 * List approved phase reports for a project.
 *
 * Returns: { reports: [{ phase, version, approvedAt, fileName, downloadUrl }] }
 *
 * Reads from the on-disk per-project directory created by savePhaseReport().
 * Used by the project view to surface "Download approved report" links per
 * phase. Empty array if no reports have been approved yet.
 */

import { NextResponse } from "next/server";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { currentUser } from "@/lib/auth";
import { getProject } from "@/lib/services/projects";

interface ReportEntry {
  phase: number;
  version: number;
  approvedAt: string;
  fileName: string;
  downloadUrl: string;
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
  const shortId = projectId.replace(/-/g, "").slice(0, 6);
  return `${slugify(projectName)}-${shortId}`;
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });

  const dir = join(reportsBasePath(), projectDirName(project.id, project.name));
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return NextResponse.json({ reports: [] });
  }

  const reports: ReportEntry[] = [];
  // Filename pattern: phase-<n>-v<seq>-<iso>.md  (iso has colons replaced by `-`)
  const re = /^phase-(\d+)-v(\d+)-(.+)\.md$/;
  for (const name of entries) {
    const m = re.exec(name);
    if (!m) continue;
    let approvedAt: string;
    try {
      const s = await stat(join(dir, name));
      approvedAt = s.mtime.toISOString();
    } catch {
      approvedAt = "";
    }
    reports.push({
      phase: parseInt(m[1], 10),
      version: parseInt(m[2], 10),
      approvedAt,
      fileName: name,
      downloadUrl: `/api/projects/${project.id}/phase-reports/${encodeURIComponent(name)}`,
    });
  }
  // Sort: phase ascending, then version descending (latest first per phase).
  reports.sort((a, b) => a.phase - b.phase || b.version - a.version);

  return NextResponse.json({ reports });
}
