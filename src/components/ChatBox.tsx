"use client";

import { memo, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Download, Paperclip, ThumbsUp, ThumbsDown, Plus } from "lucide-react";
import type { MessageDTO, StreamChunk } from "@/lib/types";

export interface ChatBoxProps {
  /** REST endpoint to GET initial history and POST new messages. */
  endpoint: string;
  /** Optional callback invoked when an SSE event signals a working_case update. */
  onWorkingCaseUpdate?: (key: string, value: unknown) => void;
  /** Optional callback invoked when an SSE event signals a phase completion. */
  onPhaseComplete?: (phase: number) => void;
  placeholder?: string;
  /** Brand colour for the send button + user-message bubble. */
  accent?: "yellow" | "orange";
  /** When true: if history is empty on mount, auto-POST an empty body to
   *  trigger the server's "kickoff" path (welcome message + first batch). */
  kickoffOnEmpty?: boolean;
  /** When set, exposes a paperclip button that uploads a file to this URL.
   *  Server is expected to extract Discovery answers from the doc and reply
   *  with a JSON { summary, captured }. */
  uploadEndpoint?: string;
  /** Extra fields merged into every POST body (e.g. { phase: 2 } so the
   *  server-side route can dispatch to the right phase handler). */
  bodyExtras?: Record<string, unknown>;
  /** When set, show a 👍/👎 feedback control under completed assistant answers.
   *  Only "chat" is supported server-side today. */
  feedbackMode?: "chat";
  /** When true, show a "New conversation" button that DELETEs the endpoint to
   *  clear the thread. Mitigates history-context drift; also lets a user reset. */
  clearable?: boolean;
}

interface DisplayMessage {
  role: "user" | "assistant";
  content: string;
  /** DB id of the persisted message (from history, or the stream's done event).
   *  Required to attach feedback to this specific answer. */
  id?: number;
  /** True while assistant is streaming. */
  streaming?: boolean;
}

const TAG_STRIP_RE = /```g2p-advisor:(?:record|phase_complete)[\s\S]*?```/g;

interface BubbleProps {
  message: DisplayMessage;
  bubbleClass: string;
  feedbackMode?: "chat";
}

/**
 * 👍/👎 + optional note on one assistant answer. A thumbs-down reveals a note
 * box so the user can say what was missing — that note is the highest-value
 * gap signal. Posts to /api/feedback, which stores it (with the answer's
 * retrieval trace) in answer_feedback for the wiki gap pipeline.
 */
function FeedbackControl({ messageId, mode }: { messageId: number; mode: "chat" }): JSX.Element {
  const [rating, setRating] = useState<-1 | 1 | null>(null);
  const [showNote, setShowNote] = useState(false);
  const [note, setNote] = useState("");
  const [noteSent, setNoteSent] = useState(false);

  async function post(body: Record<string, unknown>): Promise<void> {
    try {
      await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId, mode, ...body }),
      });
    } catch {
      // Feedback is best-effort; a failure shouldn't disrupt the chat.
    }
  }

  function rate(value: -1 | 1): void {
    setRating(value);
    void post({ rating: value });
    if (value === -1) setShowNote(true);
  }

  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      <div className="flex items-center gap-1 text-brand-black/40">
        <button
          type="button"
          onClick={() => rate(1)}
          aria-label="Helpful"
          title="Helpful"
          className={`rounded p-1 hover:text-brand-orange ${rating === 1 ? "text-brand-orange" : ""}`}
        >
          <ThumbsUp size={13} />
        </button>
        <button
          type="button"
          onClick={() => rate(-1)}
          aria-label="Not helpful"
          title="Not helpful — tell us what was missing"
          className={`rounded p-1 hover:text-brand-orange ${rating === -1 ? "text-brand-orange" : ""}`}
        >
          <ThumbsDown size={13} />
        </button>
        {rating !== null && !showNote ? (
          <span className="ml-1 text-xs text-brand-black/40">Thanks for the feedback.</span>
        ) : null}
      </div>
      {showNote ? (
        noteSent ? (
          <span className="text-xs text-brand-black/40">Thanks — logged for the docs team.</span>
        ) : (
          <div className="flex flex-col gap-1">
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What was missing or wrong? (optional)"
              rows={2}
              className="w-full rounded border border-brand-grey p-1.5 text-xs text-brand-black focus:border-brand-orange focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                if (note.trim()) void post({ note: note.trim() });
                setNoteSent(true);
              }}
              className="self-start rounded border border-brand-grey px-2 py-1 text-xs text-brand-black/70 hover:border-brand-orange hover:text-brand-orange"
            >
              Send
            </button>
          </div>
        )
      ) : null}
    </div>
  );
}

/**
 * Trigger a browser download of plain text as a .txt file. Uses a transient
 * blob URL — no server round-trip, no persistence beyond the user's download.
 */
function downloadTextAsFile(text: string, filename: string): void {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Defer revoke so Safari has a chance to start the download before the URL
  // is invalidated.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Memoised bubble. Without this, every keystroke in the input box re-renders
 * every bubble in the list and re-invokes ReactMarkdown on each — which makes
 * typing feel laggy as message history grows.
 */
const MessageBubble = memo(function MessageBubble({ message, bubbleClass, feedbackMode }: BubbleProps): JSX.Element {
  const stripped = message.content.replace(TAG_STRIP_RE, "").trim();
  // Feedback only on completed, persisted assistant answers with real content.
  const canFeedback =
    feedbackMode !== undefined &&
    message.role === "assistant" &&
    !message.streaming &&
    typeof message.id === "number" &&
    stripped.length > 40;
  // Show download only on completed assistant messages with non-trivial
  // content. User messages download is unhelpful (the user typed it); empty
  // or in-flight streams have nothing to save.
  const canDownload =
    message.role === "assistant" && !message.streaming && stripped.length > 40;

  function handleDownload(): void {
    const stamp = new Date()
      .toISOString()
      .replace(/[:T]/g, "-")
      .replace(/\..+$/, "");
    downloadTextAsFile(stripped, `advisor-message-${stamp}.txt`);
  }

  return (
    <div className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
      <div className={`group relative max-w-2xl rounded-lg px-4 py-2 ${bubbleClass}`}>
        <div className="prose-chat">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              // Ensure all rendered links (markdown + GFM autolinked URLs)
              // open in a new tab so the user doesn't lose their chat session
              // when clicking. Styling (blue + underline) comes from
              // .prose-chat a in globals.css.
              a: ({ node: _node, ...props }) => (
                <a {...props} target="_blank" rel="noopener noreferrer" />
              ),
            }}
          >
            {stripped || (message.streaming ? "…" : "")}
          </ReactMarkdown>
        </div>
        {canDownload ? (
          <button
            type="button"
            onClick={handleDownload}
            title="Download this message as a .txt file"
            className="absolute -bottom-2 -right-2 hidden rounded-full border border-brand-grey bg-white p-1.5 text-brand-black/60 shadow-sm hover:border-brand-orange hover:text-brand-orange group-hover:block"
            aria-label="Download message as text file"
          >
            <Download size={12} />
          </button>
        ) : null}
        {canFeedback ? <FeedbackControl messageId={message.id as number} mode={feedbackMode as "chat"} /> : null}
      </div>
    </div>
  );
});

export function ChatBox({
  endpoint,
  onWorkingCaseUpdate,
  onPhaseComplete,
  placeholder = "Type your message…",
  accent = "yellow",
  kickoffOnEmpty = false,
  uploadEndpoint,
  bodyExtras,
  feedbackMode,
  clearable,
}: ChatBoxProps): JSX.Element {
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  // Tracks the endpoint we've already initialised for. Guards against React
  // 18 Strict Mode double-invocation of the mount effect: without this, the
  // second mount's setMessages(initial) wipes out the placeholder that the
  // first mount's kickoff inserted, and all subsequent streamed deltas have
  // no assistant bubble to write into → welcome silently disappears.
  const initEndpointRef = useRef<string | null>(null);
  const accentClasses = {
    yellow: {
      bubble: "bg-brand-yellow text-brand-black",
      button: "bg-brand-yellow text-brand-black",
    },
    orange: {
      // Bubble uses the lighter shade for softer chat appearance; button keeps
      // the saturated brand-orange so it stays distinct as a CTA.
      bubble: "bg-brand-orange-light text-white",
      button: "bg-brand-orange text-white",
    },
  }[accent];

  // Load history on mount / when endpoint changes; if empty and kickoffOnEmpty,
  // fire the kickoff turn so the user sees an opening welcome.
  // We append `phase` (from bodyExtras) as a query param so the server-side
  // GET filters to this phase's messages only — Phase 1 chat doesn't see
  // Phase 2 thread and vice versa.
  const historyKey = `${endpoint}|phase=${(bodyExtras?.phase as number | undefined) ?? ""}`;
  useEffect(() => {
    if (initEndpointRef.current === historyKey) return;
    initEndpointRef.current = historyKey;
    void (async () => {
      const phase = bodyExtras?.phase as number | undefined;
      const url =
        typeof phase === "number"
          ? `${endpoint}${endpoint.includes("?") ? "&" : "?"}phase=${phase}`
          : endpoint;
      const res = await fetch(url);
      const data = (await res.json()) as { messages: MessageDTO[] };
      const initial = data.messages.map((m) => ({
        role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
        content: m.content,
        // pg returns BIGSERIAL ids as strings; coerce so the numeric-id gate
        // on the feedback control passes.
        id: m.id == null ? undefined : Number(m.id),
      }));
      setMessages(initial);
      if (kickoffOnEmpty && initial.length === 0) {
        void sendKickoff();
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyKey]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  async function handleUpload(file: File): Promise<void> {
    if (!uploadEndpoint || uploading || busy) return;
    setUploading(true);
    // Optimistically show what's happening — user bubble + assistant placeholder.
    setMessages((m) => [
      ...m,
      { role: "user", content: `_Uploading **${file.name}** (${(file.size / 1024).toFixed(1)} KB)…_` },
      { role: "assistant", content: "_Reading the document and extracting Discovery answers…_", streaming: true },
    ]);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(uploadEndpoint, { method: "POST", body: fd });
      const data = (await res.json().catch(() => ({}))) as {
        summary?: string;
        capturedCount?: number;
        captured?: Record<string, unknown>;
        error?: string;
      };
      if (!res.ok) {
        const errMsg = data.error ?? `HTTP ${res.status}`;
        setMessages((m) => {
          const last = m[m.length - 1];
          if (!last?.streaming) return m;
          return [
            ...m.slice(0, -1),
            { ...last, streaming: false, content: `**Upload failed:** ${errMsg}` },
          ];
        });
      } else {
        // Push captured values into the working_case panel.
        if (data.captured) {
          for (const [k, v] of Object.entries(data.captured)) {
            onWorkingCaseUpdate?.(k, v);
          }
        }
        setMessages((m) => {
          const last = m[m.length - 1];
          if (!last?.streaming) return m;
          return [
            ...m.slice(0, -1),
            { ...last, streaming: false, content: data.summary ?? "Done." },
          ];
        });
      }
    } catch (e) {
      setMessages((m) => {
        const last = m[m.length - 1];
        if (!last?.streaming) return m;
        return [
          ...m.slice(0, -1),
          { ...last, streaming: false, content: `**Upload failed:** ${(e as Error).message}` },
        ];
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function sendKickoff(): Promise<void> {
    if (busy) return;
    setBusy(true);
    // Add an assistant placeholder only — no user bubble for kickoff.
    setMessages((m) => [...m, { role: "assistant", content: "", streaming: true }]);
    await runStreamPost("");
  }

  async function handleClear(): Promise<void> {
    if (busy) return;
    if (!window.confirm("Start a new conversation? This clears the current chat history.")) return;
    try {
      await fetch(endpoint, { method: "DELETE" });
    } catch {
      // best-effort; clear the UI regardless so the user gets a fresh thread
    }
    setMessages([]);
    setInput("");
  }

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

    await runStreamPost(content);
  }

  async function runStreamPost(content: string): Promise<void> {
    // setState updaters must be PURE (no in-place mutation of prev state).
    // React 18 Strict Mode invokes updaters twice in dev to detect exactly
    // this; mutation here would cause every delta to be appended twice.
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
    const finishStreaming = (errorText?: string, messageId?: number) => {
      setMessages((m) => {
        const last = m[m.length - 1];
        if (!last?.streaming) return m;
        const stripped = last.content.replace(TAG_STRIP_RE, "").trim();
        const final = errorText
          ? (stripped ? `${stripped}\n\n_${errorText}_` : `_${errorText}_`)
          : stripped || "_(no response received from the model)_";
        return [
          ...m.slice(0, -1),
          { ...last, streaming: false, content: final, id: messageId ?? last.id },
        ];
      });
    };

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, ...(bodyExtras ?? {}) }),
      });

      if (!res.ok || !res.body) {
        const bodyText = await res.text().catch(() => "");
        finishStreaming(`Server error: HTTP ${res.status}${bodyText ? ` — ${bodyText.slice(0, 200)}` : ""}`);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      // SSE messages are framed by `data: ...\n\n`. Accumulate, split, parse.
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
                finishStreaming(undefined, chunk.messageId);
                break;
              case "error":
                finishStreaming(`Error: ${chunk.message}`);
                break;
            }
          } catch {
            // ignore malformed event
          }
        }
      }

      finishStreaming();
    } catch (e) {
      // Catch fetch failures, stream-read failures, etc. Without this, busy
      // would stay true and the placeholder bubble would never resolve.
      finishStreaming(`Stream failed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex h-full flex-col">
      {clearable && messages.length > 0 ? (
        <div className="flex justify-end border-b border-brand-grey bg-white px-4 py-1.5">
          <button
            type="button"
            onClick={handleClear}
            disabled={busy}
            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-brand-black/60 hover:text-brand-orange disabled:opacity-50"
            title="Clear this conversation and start fresh (recommended if answers drift off-topic)"
          >
            <Plus size={13} /> New conversation
          </button>
        </div>
      ) : null}
      <div ref={scrollerRef} className="flex-1 space-y-4 overflow-y-auto p-4">
        {messages.length === 0 ? (
          <div className="text-sm text-brand-black/50">
            No messages yet. Send your first message to begin.
          </div>
        ) : null}
        {messages.map((m, i) => (
          <MessageBubble
            key={i}
            message={m}
            feedbackMode={feedbackMode}
            bubbleClass={
              m.role === "user"
                ? accentClasses.bubble
                : "bg-white text-brand-black shadow-sm"
            }
          />
        ))}
      </div>
      <div className="border-t border-brand-grey bg-white p-3">
        <div className="flex gap-2">
          {uploadEndpoint ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv,text/plain,text/markdown"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleUpload(f);
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={busy || uploading}
                title="Upload a requirements document (PDF / DOCX / XLSX / CSV / TXT / MD). Meeting minutes, scattered notes, and spreadsheets all work — the advisor will extract whatever Discovery answers it can find."
                className="flex items-center justify-center rounded border border-brand-grey px-3 py-2 text-brand-black/70 hover:border-brand-orange hover:bg-brand-orange/10 hover:text-brand-orange disabled:opacity-50"
              >
                <Paperclip size={16} />
              </button>
            </>
          ) : null}
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // Enter alone → send. Shift+Enter → newline (default textarea
              // behaviour, so we just don't preventDefault).
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            disabled={busy || uploading}
            placeholder={uploading ? "Uploading…" : placeholder}
            // Auto-grow up to 6 lines; scroll thereafter. Wraps long input
            // by default (no need for explicit wrap attribute on textarea).
            rows={Math.min(6, Math.max(1, input.split("\n").length))}
            className="flex-1 resize-none rounded border border-brand-grey px-3 py-2 text-sm leading-snug focus:border-brand-yellow focus:outline-none disabled:bg-brand-grey-light"
          />
          <button
            onClick={() => void send()}
            disabled={busy || uploading || !input.trim()}
            className={`rounded px-4 py-2 text-sm font-medium hover:brightness-95 disabled:opacity-50 ${accentClasses.button}`}
          >
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
