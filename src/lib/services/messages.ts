import "server-only";
import { query } from "../db";
import type { MessageDTO } from "../types";

/**
 * List messages for a project. By default returns ALL phases' messages
 * (legacy behaviour); pass `phase` to filter to a single phase's thread.
 *
 * Phase 2's chat needs to see only Phase 2 messages — otherwise stale Phase
 * 1 walkthrough talk leaks into Phase 2's LLM context and confuses it.
 */
export async function listProjectMessages(
  projectId: string,
  options: { limit?: number; phase?: number } = {},
): Promise<MessageDTO[]> {
  const limit = options.limit ?? 200;
  if (typeof options.phase === "number") {
    return query<MessageDTO>(
      `SELECT id, role, content, created_at
       FROM project_messages
       WHERE project_id = $1 AND phase = $2
       ORDER BY id ASC
       LIMIT $3`,
      [projectId, options.phase, limit],
    );
  }
  return query<MessageDTO>(
    `SELECT id, role, content, created_at
     FROM project_messages
     WHERE project_id = $1
     ORDER BY id ASC
     LIMIT $2`,
    [projectId, limit],
  );
}

export async function appendProjectMessage(
  projectId: string,
  role: "user" | "assistant" | "system",
  content: string,
  phase = 1,
): Promise<void> {
  await query(
    `INSERT INTO project_messages (project_id, role, content, phase) VALUES ($1, $2, $3, $4)`,
    [projectId, role, content, phase],
  );
}

export async function listChatMessages(userId: string, limit = 200): Promise<MessageDTO[]> {
  return query<MessageDTO>(
    `SELECT id, role, content, created_at
     FROM chat_messages
     WHERE user_id = $1
     ORDER BY id ASC
     LIMIT $2`,
    [userId, limit],
  );
}

export async function appendChatMessage(
  userId: string,
  role: "user" | "assistant" | "system",
  content: string,
): Promise<void> {
  await query(
    `INSERT INTO chat_messages (user_id, role, content) VALUES ($1, $2, $3)`,
    [userId, role, content],
  );
}
