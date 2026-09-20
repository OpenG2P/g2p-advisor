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
import { getLLM } from "@/lib/llm";
import { chatSystemPrompt } from "@/lib/prompts/chat";
import { getWikiClient } from "@/lib/wiki/client";
import { appendChatMessage, listChatMessages, clearChatMessages } from "@/lib/services/messages";
import { runToolLoop } from "@/lib/llm/tools";
import { buildRetrievalTrace } from "@/lib/wiki/trace";
import { appendContentGap } from "@/lib/services/contentGaps";
import type { StreamChunk } from "@/lib/types";

export async function GET(): Promise<Response> {
  const user = await currentUser();
  const messages = await listChatMessages(user.id);
  return NextResponse.json({ messages });
}

// "New conversation" — clear the user's chat thread. Feedback is preserved
// (migration 0006). This is the mitigation for history-context drift: a fresh
// thread means no accumulated context to pull the model off-ground.
export async function DELETE(): Promise<Response> {
  const user = await currentUser();
  await clearChatMessages(user.id);
  return NextResponse.json({ ok: true });
}

export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  const body = (await req.json()) as { content?: string };
  const content = (body.content ?? "").trim();
  if (!content) return NextResponse.json({ error: "content is required" }, { status: 400 });

  // Inline wiki/index.md so the model can scan the page catalog up-front
  // (Karpathy's index-first retrieval pattern). CLAUDE.md remains tool-only.
  // See chatSystemPrompt() for the design rationale.
  const wiki = getWikiClient();
  const { index } = await wiki.getContextBundle();
  const system = chatSystemPrompt({ index });

  await appendChatMessage(user.id, "user", content);
  const history = await listChatMessages(user.id, 100);

  // Filter out any empty / whitespace-only assistant messages. Some providers
  // (notably Gemini's OpenAI-compat endpoint) reject the whole conversation if
  // an assistant turn has zero-length content, returning an empty completion
  // forever — which then gets persisted as another empty message, etc.
  const initialMessages = [
    { role: "system" as const, content: system },
    ...history
      .filter((m) => !(m.role === "assistant" && (m.content ?? "").trim() === ""))
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
  ];

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: StreamChunk) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));

      try {
        const llm = getLLM("chat");
        const userIdentity = user.email ?? user.name ?? user.id;
        const result = await runToolLoop({
          client: llm.client,
          model: llm.model,
          anthropic: llm.anthropic,
          messages: initialMessages,
          temperature: 0.3,
          onContent: (delta) => send({ type: "delta", text: delta }),
          onToolCall: (obs) => {
            // Server-side log only; not surfaced to the client UI in v0.2.
            console.log(`[chat] tool_call ${obs.name} args=${JSON.stringify(obs.arguments)}`);
          },
          gapWriter: {
            onFlagGap: async (gap) => {
              await appendContentGap({ ...gap, user_identity: userIdentity });
            },
          },
          // Force the model to call a wiki tool on the first iteration —
          // smaller models (Haiku, Gemini Flash) skip retrieval otherwise
          // even when the prompt mandates it. See chatSystemPrompt() docstring.
          forceToolOnFirstIteration: true,
        });

        // Don't persist empty/whitespace-only assistant turns — they'd poison
        // the next turn's history (see the empty-message-filter above for why).
        const trimmed = result.finalText.trim();
        let messageId: number | undefined;
        if (trimmed) {
          // Reconstruct which wiki pages retrieval surfaced / the model opened,
          // and store it on the message so the feedback endpoint can attach it
          // to any 👍/👎 the user later gives this answer.
          const trace = await buildRetrievalTrace(result.toolCalls);
          messageId = await appendChatMessage(user.id, "assistant", result.finalText, {
            trace,
            model: llm.model,
          });
        } else {
          console.warn(
            `[chat] not persisting empty assistant turn (would corrupt history). ` +
              `iterations=${result.iterations} tool_calls=${result.toolCalls.length}`,
          );
        }
        console.log(
          `[chat] tool-loop iterations=${result.iterations} tool_calls=${result.toolCalls.length}`,
        );

        send({ type: "done", messageId });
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
