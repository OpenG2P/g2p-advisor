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

/**
 * Delete a user's entire chat thread (the "New conversation" / clear action).
 * Feedback rows survive — migration 0006 sets answer_feedback.chat_message_id
 * to NULL rather than cascading, and the feedback text is denormalised.
 */
export async function clearChatMessages(userId: string): Promise<void> {
  await query(`DELETE FROM chat_messages WHERE user_id = $1`, [userId]);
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
  opts: { trace?: unknown[]; model?: string | null } = {},
): Promise<number> {
  const rows = await query<{ id: number }>(
    `INSERT INTO chat_messages (user_id, role, content, retrieval_trace, model)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     RETURNING id`,
    [userId, role, content, JSON.stringify(opts.trace ?? []), opts.model ?? null],
  );
  // pg returns BIGSERIAL as a string — coerce so the client's numeric id check
  // (and the feedback control's gating) works.
  return Number(rows[0]?.id ?? 0);
}

/**
 * Assemble the fields the feedback endpoint needs for one chat answer: the
 * answer text + its stored trace/model, and the immediately-preceding user
 * question. Returns null if the id isn't an assistant message owned by userId.
 */
export async function getChatAnswerForFeedback(
  userId: string,
  messageId: number,
): Promise<{ question: string; answer: string; trace: unknown[]; model: string | null } | null> {
  const ans = await query<{ content: string; retrieval_trace: unknown[]; model: string | null }>(
    `SELECT content, retrieval_trace, model
     FROM chat_messages
     WHERE id = $1 AND user_id = $2 AND role = 'assistant'`,
    [messageId, userId],
  );
  if (ans.length === 0) return null;
  const q = await query<{ content: string }>(
    `SELECT content FROM chat_messages
     WHERE user_id = $1 AND role = 'user' AND id < $2
     ORDER BY id DESC LIMIT 1`,
    [userId, messageId],
  );
  return {
    question: q[0]?.content ?? "",
    answer: ans[0].content,
    trace: Array.isArray(ans[0].retrieval_trace) ? ans[0].retrieval_trace : [],
    model: ans[0].model,
  };
}
