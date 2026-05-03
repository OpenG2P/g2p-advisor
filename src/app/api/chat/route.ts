/**
 * Chat-mode endpoint. Streams a wiki-grounded answer back as SSE.
 * Single thread per user (chat_messages table). Reads CLAUDE.md and the wiki
 * index inline; the model drills into specific pages via the index when it
 * needs to (it can ask the user follow-ups; this endpoint just runs one turn).
 */

import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { getOpenAI, MODEL } from "@/lib/openai";
import { chatSystemPrompt } from "@/lib/prompts/chat";
import { appendChatMessage, listChatMessages } from "@/lib/services/messages";
import { readWikiContextBundle } from "@/lib/wiki/reader";
import type { StreamChunk } from "@/lib/types";

export async function GET(): Promise<Response> {
  const user = await currentUser();
  const messages = await listChatMessages(user.id);
  return NextResponse.json({ messages });
}

export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  const body = (await req.json()) as { content?: string };
  const content = (body.content ?? "").trim();
  if (!content) return NextResponse.json({ error: "content is required" }, { status: 400 });

  const { claudeMd, index } = await readWikiContextBundle();
  const system = chatSystemPrompt({ claudeMd, wikiIndex: index });

  await appendChatMessage(user.id, "user", content);
  const history = await listChatMessages(user.id, 100);

  const openai = getOpenAI();
  const messages = [
    { role: "system" as const, content: system },
    ...history.map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
  ];

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: StreamChunk) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));

      let fullText = "";
      try {
        const completion = await openai.chat.completions.create({
          model: MODEL,
          messages,
          stream: true,
          temperature: 0.3,
        });
        for await (const part of completion) {
          const delta = part.choices[0]?.delta?.content ?? "";
          if (delta) {
            fullText += delta;
            send({ type: "delta", text: delta });
          }
        }
        await appendChatMessage(user.id, "assistant", fullText);
        send({ type: "done" });
        controller.close();
      } catch (e) {
        send({ type: "error", message: (e as Error).message });
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
