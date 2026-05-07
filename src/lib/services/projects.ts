import "server-only";
import { query, queryOne } from "../db";
import type { ProjectDTO } from "../types";

export async function listProjects(userId: string): Promise<ProjectDTO[]> {
  return query<ProjectDTO>(
    `SELECT id, user_id, name, current_phase, status, working_case, created_at, updated_at
     FROM projects
     WHERE user_id = $1
     ORDER BY updated_at DESC`,
    [userId],
  );
}

export async function getProject(userId: string, projectId: string): Promise<ProjectDTO | null> {
  return queryOne<ProjectDTO>(
    `SELECT id, user_id, name, current_phase, status, working_case, created_at, updated_at
     FROM projects
     WHERE user_id = $1 AND id = $2`,
    [userId, projectId],
  );
}

export async function createProject(userId: string, name: string): Promise<ProjectDTO> {
  const row = await queryOne<ProjectDTO>(
    `INSERT INTO projects (user_id, name)
     VALUES ($1, $2)
     RETURNING id, user_id, name, current_phase, status, working_case, created_at, updated_at`,
    [userId, name],
  );
  if (!row) throw new Error("Failed to create project");
  return row;
}

/**
 * Permanently delete a project and everything attached to it.
 *
 * DB cleanup: ON DELETE CASCADE on `project_messages.project_id`,
 * `phase_reports.project_id`, `build_jobs.project_id`, and (transitively)
 * `build_job_events.build_job_id` means a single DELETE on the projects row
 * removes:
 *   - the project row (including its `working_case` JSONB)
 *   - all chat messages for that project
 *   - all phase reports for that project
 *   - all build_jobs and their events for that project
 *
 * On-disk cleanup: tear down the per-project workspace dir BEFORE the DB
 * delete. Order matters — if the workspace removal fails, we want the row
 * to stay so a retry is possible.
 *
 * Sandbox stack teardown (docker-compose down) lands when the sandbox step
 * is implemented (see orchestrator step 8).
 */
export async function deleteProject(userId: string, projectId: string): Promise<void> {
  const project = await getProject(userId, projectId);
  if (!project) return;

  const { tearDownProjectWorkspace } = await import("../build/workspace");
  try {
    await tearDownProjectWorkspace(project.id, project.name);
  } catch (e) {
    console.error(`[projects] workspace teardown failed for ${project.id}:`, (e as Error).message);
    throw e;
  }

  await query(`DELETE FROM projects WHERE user_id = $1 AND id = $2`, [userId, projectId]);
}

/**
 * Set or update one fact key in the project's working_case JSONB.
 * Used by the Phase 1 walkthrough when the LLM emits a record tag.
 */
export async function setWorkingCaseValue(
  userId: string,
  projectId: string,
  key: string,
  value: unknown,
): Promise<void> {
  await query(
    `UPDATE projects
     SET working_case = jsonb_set(working_case, ARRAY[$3]::text[], $4::jsonb, true),
         updated_at = NOW()
     WHERE user_id = $1 AND id = $2`,
    [userId, projectId, key, JSON.stringify(value)],
  );
}

export async function setProjectPhase(
  userId: string,
  projectId: string,
  phase: number,
): Promise<void> {
  await query(
    `UPDATE projects SET current_phase = $3, updated_at = NOW() WHERE user_id = $1 AND id = $2`,
    [userId, projectId, phase],
  );
}
