"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { MessageDTO, StreamChunk } from "@/lib/types";

export interface ChatBoxProps {
  /** REST endpoint to GET initial history and POST new messages. */
  endpoint: string;
  /** Optional callback invoked when an SSE event signals a working_case update. */
  onWorkingCaseUpdate?: (key: string, value: unknown) => void;
  /** Optional callback invoked when an SSE event signals a phase completion. */
  onPhaseComplete?: (phase: number) => void;
  placeholder?: string;
}

interface DisplayMessage {
  role: "user" | "assistant";
  content: string;
  /** True while assistant is streaming. */
  streaming?: boolean;
}

const TAG_STRIP_RE = /```g2p-advisor:(?:record|phase_complete)[\s\S]*?```/g;

export function ChatBox({
  endpoint,
  onWorkingCaseUpdate,
  onPhaseComplete,
  placeholder = "Type your message…",
}: ChatBoxProps): JSX.Element {
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const scrollerRef = useRef<HTMLDivElement>(null);

  // Load history on mount / when endpoint changes
  useEffect(() => {
    void (async () => {
      const res = await fetch(endpoint);
      const data = (await res.json()) as { messages: MessageDTO[] };
      setMessages(
        data.messages.map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: m.content,
        })),
      );
    })();
  }, [endpoint]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  async function send(): Promise<void> {
    const content = input.trim();
    if (!content || busy) return;
    setInput("");
    setBusy(true);

    setMessages((m) => [
      ...m,
      { role: "user", content },
      { role: "assistant", content: "", streaming: true },
    ]);

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });

    if (!res.ok || !res.body) {
      setMessages((m) => {
        const last = m[m.length - 1];
        if (last?.streaming) {
          last.content = `Error: HTTP ${res.status}`;
          last.streaming = false;
        }
        return [...m];
      });
      setBusy(false);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // SSE messages are framed by `data: ...\n\n`. Accumulate, split, parse.
    // IMPORTANT: setState updaters must be PURE (no in-place mutation of prev
    // state). React 18 Strict Mode invokes updaters twice in dev to detect
    // exactly this; mutation here would cause every delta to be appended twice.
    const update = (deltaText: string) => {
      setMessages((m) => {
        const last = m[m.length - 1];
        if (!last || last.role !== "assistant") return m;
        return [
          ...m.slice(0, -1),
          { ...last, content: last.content + deltaText },
        ];
      });
    };
    const finishStreaming = () => {
      setMessages((m) => {
        const last = m[m.length - 1];
        if (!last?.streaming) return m;
        return [
          ...m.slice(0, -1),
          {
            ...last,
            streaming: false,
            content: last.content.replace(TAG_STRIP_RE, "").trim(),
          },
        ];
      });
    };

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop() ?? "";
      for (const evt of events) {
        const line = evt.trim();
        if (!line.startsWith("data:")) continue;
        const json = line.slice(5).trim();
        if (!json) continue;
        try {
          const chunk = JSON.parse(json) as StreamChunk;
          switch (chunk.type) {
            case "delta":
              update(chunk.text);
              break;
            case "working_case_update":
              onWorkingCaseUpdate?.(chunk.key, chunk.value);
              break;
            case "phase_complete":
              onPhaseComplete?.(chunk.phase);
              break;
            case "done":
              finishStreaming();
              break;
            case "error":
              update(`\n\n_Error: ${chunk.message}_`);
              finishStreaming();
              break;
          }
        } catch {
          // ignore malformed event
        }
      }
    }

    finishStreaming();
    setBusy(false);
  }

  return (
    <div className="flex h-full flex-col">
      <div ref={scrollerRef} className="flex-1 space-y-4 overflow-y-auto p-4">
        {messages.length === 0 ? (
          <div className="text-sm text-brand-black/50">
            No messages yet. Send your first message to begin.
          </div>
        ) : null}
        {messages.map((m, i) => (
          <div key={i} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
            <div
              className={`max-w-2xl rounded-lg px-4 py-2 ${
                m.role === "user"
                  ? "bg-brand-yellow text-brand-black"
                  : "bg-white text-brand-black shadow-sm"
              }`}
            >
              <div className="prose-chat">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>
                  {m.content.replace(TAG_STRIP_RE, "").trim() ||
                    (m.streaming ? "…" : "")}
                </ReactMarkdown>
              </div>
            </div>
          </div>
        ))}
      </div>
      <div className="border-t border-brand-grey bg-white p-3">
        <div className="flex gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            disabled={busy}
            placeholder={placeholder}
            className="flex-1 rounded border border-brand-grey px-3 py-2 text-sm focus:border-brand-yellow focus:outline-none disabled:bg-brand-grey-light"
          />
          <button
            onClick={() => void send()}
            disabled={busy || !input.trim()}
            className="rounded bg-brand-yellow px-4 py-2 text-sm font-medium text-brand-black hover:brightness-95 disabled:opacity-50"
          >
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
