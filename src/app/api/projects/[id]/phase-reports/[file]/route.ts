/**
 * Stream a single approved phase-report markdown file as a download.
 *
 * Path-traversal guarded: only filenames matching the expected
 * `phase-<n>-v<seq>-<iso>.md` pattern are served, and only from the project's
 * own report directory (computed from project_id + project_name; can't be
 * coerced from the URL).
 */

import { NextResponse } from "next/server";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { currentUser } from "@/lib/auth";
import { getProject } from "@/lib/services/projects";

const FILENAME_RE = /^phase-\d+-v\d+-[A-Za-z0-9.\-:T]+\.md$/;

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
  { params }: { params: Promise<{ id: string; file: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id, file } = await params;
  const decoded = decodeURIComponent(file);

  // Strict allow-list on filename shape — prevents traversal via `../foo`.
  if (!FILENAME_RE.test(decoded)) {
    return NextResponse.json({ error: "invalid filename" }, { status: 400 });
  }

  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });

  const dir = join(reportsBasePath(), projectDirName(project.id, project.name));
  const fullPath = join(dir, decoded);

  // Defence in depth: resolved path must stay within the project's dir.
  if (!fullPath.startsWith(dir + "/")) {
    return NextResponse.json({ error: "invalid path" }, { status: 400 });
  }

  let body: string;
  try {
    body = await readFile(fullPath, "utf8");
  } catch {
    return NextResponse.json({ error: "report not found" }, { status: 404 });
  }

  return new Response(body, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${decoded}"`,
      "Cache-Control": "no-store",
    },
  });
}
