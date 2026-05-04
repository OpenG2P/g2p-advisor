/**
 * Chat-mode endpoint.
 *
 * Streams a wiki-grounded answer back as SSE. Uses OpenAI function calling
 * via runToolLoop, so the model can call wiki_search / wiki_get_page /
 * wiki_list_by_type to ground its answer in actual page bodies before
 * synthesising the response.
 *
 * Single thread per user (chat_messages table).
 */

import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { getOpenAI, MODEL } from "@/lib/openai";
import { chatSystemPrompt } from "@/lib/prompts/chat";
import { appendChatMessage, listChatMessages } from "@/lib/services/messages";
import { getWikiClient } from "@/lib/wiki/client";
import { runToolLoop } from "@/lib/llm/tools";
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

  const wiki = getWikiClient();
  const { claudeMd, index } = await wiki.getContextBundle();
  const system = chatSystemPrompt({ claudeMd, wikiIndex: index });

  await appendChatMessage(user.id, "user", content);
  const history = await listChatMessages(user.id, 100);

  const initialMessages = [
    { role: "system" as const, content: system },
    ...history.map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
  ];

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: StreamChunk) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));

      try {
        const result = await runToolLoop({
          client: getOpenAI(),
          model: MODEL,
          messages: initialMessages,
          temperature: 0.3,
          onContent: (delta) => send({ type: "delta", text: delta }),
          onToolCall: (obs) => {
            // Server-side log only; not surfaced to the client UI in v0.2.
            console.log(`[chat] tool_call ${obs.name} args=${JSON.stringify(obs.arguments)}`);
          },
        });

        await appendChatMessage(user.id, "assistant", result.finalText);
        console.log(
          `[chat] tool-loop iterations=${result.iterations} tool_calls=${result.toolCalls.length}`,
        );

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
