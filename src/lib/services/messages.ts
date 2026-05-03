import "server-only";
import { query } from "../db";
import type { MessageDTO } from "../types";

export async function listProjectMessages(projectId: string, limit = 200): Promise<MessageDTO[]> {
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
): Promise<void> {
  await query(
    `INSERT INTO project_messages (project_id, role, content) VALUES ($1, $2, $3)`,
    [projectId, role, content],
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
