import "server-only";
import { query } from "../db";

/**
 * Record one piece of answer feedback (answer_feedback, migration 0004).
 *
 * The raw substrate for the gap pipeline: a rating and/or note on a specific
 * answer, denormalised with the question, answer, retrieval trace, and model so
 * an exported gap record is self-contained. Read by the wiki's `elicit:triage`.
 */
export async function recordAnswerFeedback(input: {
  userId: string;
  mode: "chat" | "project";
  chatMessageId?: number | null;
  projectMessageId?: number | null;
  question: string;
  answer: string;
  rating?: -1 | 1 | null;
  note?: string | null;
  persona?: string | null;
  model?: string | null;
  trace?: unknown[];
}): Promise<number> {
  const rows = await query<{ id: number }>(
    `INSERT INTO answer_feedback
       (user_id, mode, chat_message_id, project_message_id, question, answer,
        rating, note, persona, model, retrieval_trace)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     RETURNING id`,
    [
      input.userId,
      input.mode,
      input.chatMessageId ?? null,
      input.projectMessageId ?? null,
      input.question,
      input.answer,
      input.rating ?? null,
      input.note ?? null,
      input.persona ?? null,
      input.model ?? null,
      JSON.stringify(input.trace ?? []),
    ],
  );
  return rows[0]?.id ?? 0;
}
