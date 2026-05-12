/**
 * Per-project workspace on the advisor host.
 *
 * Layout under WORKSPACE_PATH (default `<repo-root>/workspace/`):
 *
 *   workspace/
 *     <slug>-<short-uuid>/
 *       reference/                   ← `git clone https://github.com/OpenG2P/farmer-registry`
 *       extension/                   ← generated <mnemonic>-extension repo (push target)
 *       deployment/                  ← generated <mnemonic>-deployment repo (push target)
 *       sandbox.env                  ← env file rendered for docker-compose.sandbox.yaml
 *       run-<job-id>/                ← per-build-run scratch (smoke-test logs, etc.)
 *
 * The orchestrator wipes and recreates `extension/` and `deployment/` on
 * every run (codegen is destructive). `reference/` is recloned fresh per
 * run so substitutions never see drift from a prior build's edits.
 */

import "server-only";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface ProjectWorkspace {
  /** The project root for everything related to this project. */
  root: string;
  /** Fresh clone of the reference repo (Farmer Registry). */
  reference: string;
  /** Mutable tree that becomes <mnemonic>-extension on GitLab. */
  extension: string;
  /** Mutable tree that becomes <mnemonic>-deployment on GitLab. */
  deployment: string;
  /** Per-run scratch directory (logs, smoke-test reports). */
  runDir: string;
}

function workspaceBase(): string {
  if (process.env.WORKSPACE_PATH) return resolve(process.env.WORKSPACE_PATH);
  return resolve(process.cwd(), "workspace");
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

export function projectWorkspaceDirName(projectId: string, projectName: string): string {
  const shortId = projectId.replace(/-/g, "").slice(0, 6);
  return `${slugify(projectName)}-${shortId}`;
}

export async function ensureProjectWorkspace(
  projectId: string,
  projectName: string,
  buildJobId: string,
): Promise<ProjectWorkspace> {
  const root = join(workspaceBase(), projectWorkspaceDirName(projectId, projectName));
  const ws: ProjectWorkspace = {
    root,
    reference: join(root, "reference"),
    extension: join(root, "extension"),
    deployment: join(root, "deployment"),
    runDir: join(root, `run-${buildJobId}`),
  };
  await mkdir(ws.root, { recursive: true });
  await mkdir(ws.runDir, { recursive: true });
  return ws;
}

/** Wipe a directory and recreate it empty. Used between runs for the destructive trees. */
export async function resetDirectory(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true });
}

/** Tear down everything the project owns on disk. Called from deleteProject(). */
export async function tearDownProjectWorkspace(
  projectId: string,
  projectName: string,
): Promise<void> {
  const root = join(workspaceBase(), projectWorkspaceDirName(projectId, projectName));
  await rm(root, { recursive: true, force: true });
}
