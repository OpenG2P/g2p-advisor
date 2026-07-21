/**
 * Answer-feedback endpoint.
 *
 * A user rates a chat answer 👍/👎 (optionally with a note). We look the answer
 * up by id — which also gives us its stored retrieval trace and model, and the
 * preceding question — and record it in answer_feedback, the raw substrate the
 * wiki's gap pipeline (`elicit:triage`) later reads.
 *
 * Chat mode only for now; project-mode answers don't yet store a trace.
 */

import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { getChatAnswerForFeedback } from "@/lib/services/messages";
import { recordAnswerFeedback } from "@/lib/services/feedback";

export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  const body = (await req.json()) as {
    messageId?: number;
    mode?: string;
    rating?: number;
    note?: string;
  };

  const messageId = Number(body.messageId);
  if (!Number.isInteger(messageId) || messageId <= 0) {
    return NextResponse.json({ error: "messageId is required" }, { status: 400 });
  }
  if (body.mode && body.mode !== "chat") {
    return NextResponse.json({ error: "only chat feedback is supported" }, { status: 400 });
  }

  const rating = body.rating === 1 ? 1 : body.rating === -1 ? -1 : null;
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 4000) || null : null;
  if (rating === null && note === null) {
    return NextResponse.json({ error: "a rating or a note is required" }, { status: 400 });
  }

  const answer = await getChatAnswerForFeedback(user.id, messageId);
  if (!answer) {
    return NextResponse.json({ error: "message not found" }, { status: 404 });
  }

  const id = await recordAnswerFeedback({
    userId: user.id,
    mode: "chat",
    chatMessageId: messageId,
    question: answer.question,
    answer: answer.answer,
    rating,
    note,
    model: answer.model,
    trace: answer.trace,
  });

  return NextResponse.json({ ok: true, id });
}
