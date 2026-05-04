/**
 * Extract plain text from an uploaded requirements document and use the LLM
 * to map any Discovery item answers it contains into the project's
 * working_case. Supports PDF, DOCX, TXT, MD.
 *
 * The flow:
 *   1. Read raw file buffer (already in memory — Next.js multipart parsing).
 *   2. Convert to plain text via pdf-parse / mammoth / utf-8 decode.
 *   3. Call OpenAI with a system prompt that includes the playbook's
 *      Discovery items and instructs the model to emit g2p-advisor:record
 *      tags for every answer it can extract from the doc.
 *   4. Parse the tags out of the response. Apply each as a working_case write.
 *   5. Return a summary message describing what was captured. Caller persists
 *      the summary as an assistant message in project_messages.
 */

import "server-only";
// pdf-parse's default entrypoint runs a debug self-test on import that tries
// to open a fixture file shipped with the package; this breaks `next build`
// page-data collection. The library entry sidesteps that.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-expect-error — no type defs for the deep path
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import mammoth from "mammoth";
import { getOpenAI, MODEL } from "../openai";
import { getWikiClient } from "../wiki/client";
import { parsePlaybook } from "../wiki/playbook";
import { setWorkingCaseValue } from "./projects";

export interface ExtractResult {
  /** Number of Discovery items captured from the document. */
  capturedCount: number;
  /** Map of item id → captured value. */
  captured: Record<string, unknown>;
  /** Human-readable summary the UI shows as an assistant message. */
  summary: string;
  /** Unrecognised text that didn't map to any Discovery item, if any. */
  notes?: string;
}

const MIME_HANDLERS: Record<string, "pdf" | "docx" | "text"> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/msword": "docx",
  "text/plain": "text",
  "text/markdown": "text",
};

function kindForFile(name: string, mime: string): "pdf" | "docx" | "text" | null {
  if (MIME_HANDLERS[mime]) return MIME_HANDLERS[mime];
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".docx") || lower.endsWith(".doc")) return "docx";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text";
  return null;
}

async function extractText(kind: "pdf" | "docx" | "text", buffer: Buffer): Promise<string> {
  if (kind === "pdf") {
    const result = await pdfParse(buffer);
    return result.text;
  }
  if (kind === "docx") {
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  }
  return buffer.toString("utf8");
}

const RECORD_FENCE_RE = /```g2p-advisor:record\s*([\s\S]*?)```/g;

function buildSystemPrompt(args: {
  projectName: string;
  workingCase: Record<string, unknown>;
  discoveryItemsJson: string;
}): string {
  const captured = Object.entries(args.workingCase)
    .map(([k, v]) => `  - ${k}: ${JSON.stringify(v)}`)
    .join("\n");
  return [
    `You are extracting Phase 1 (Requirements Analysis) Discovery item answers`,
    `from an uploaded requirements document for project "${args.projectName}".`,
    ``,
    `For EVERY Discovery item below where the document clearly answers the`,
    `question, emit a fenced JSON record tag at the START of your reply:`,
    ``,
    "    ```g2p-advisor:record",
    `    {"id": "<discovery_item_id>", "value": <typed-value>}`,
    "    ```",
    ``,
    `Use the EXACT Discovery item id. The value must match the item's Type`,
    `(string for text/prose; number for number; boolean for boolean; array for`,
    `list; object for classification).`,
    ``,
    `Rules:`,
    `- Do NOT invent values. If the document doesn't unambiguously answer an`,
    `  item, leave it out.`,
    `- Do NOT re-record items already in working_case below — even if the doc`,
    `  also covers them.`,
    `- For conditional follow-ups, only record them if the parent answer is`,
    `  satisfied (either already captured or being captured in this pass).`,
    `- After all the record tags, write a SHORT human-readable summary (2-4`,
    `  sentences) of what you captured and any notable items the document`,
    `  did NOT answer. Do NOT list every item — group by area.`,
    ``,
    `=========== ALREADY-CAPTURED working_case ===========`,
    captured || "(empty)",
    ``,
    `=========== DISCOVERY ITEMS (Phase 1) ===========`,
    args.discoveryItemsJson,
  ].join("\n");
}

interface ExtractedTag {
  id: string;
  value: unknown;
}

function parseRecordTags(text: string): { tags: ExtractedTag[]; remaining: string } {
  const tags: ExtractedTag[] = [];
  for (const m of text.matchAll(RECORD_FENCE_RE)) {
    try {
      const obj = JSON.parse(m[1].trim()) as { id?: string; value?: unknown };
      if (typeof obj.id === "string") tags.push({ id: obj.id, value: obj.value });
    } catch {
      // skip malformed
    }
  }
  const remaining = text.replace(RECORD_FENCE_RE, "").trim();
  return { tags, remaining };
}

export async function extractRequirementsFromDoc(args: {
  userId: string;
  projectId: string;
  projectName: string;
  workingCase: Record<string, unknown>;
  fileName: string;
  fileMime: string;
  fileBuffer: Buffer;
}): Promise<ExtractResult> {
  const kind = kindForFile(args.fileName, args.fileMime);
  if (!kind) {
    throw new Error(
      `Unsupported file type: ${args.fileName} (${args.fileMime}). Supported: PDF, DOCX, TXT, MD.`,
    );
  }

  const docText = (await extractText(kind, args.fileBuffer)).slice(0, 80_000);
  if (!docText.trim()) {
    return {
      capturedCount: 0,
      captured: {},
      summary: `I couldn't extract any text from \`${args.fileName}\`. The file may be scanned or empty.`,
    };
  }

  const wiki = getWikiClient();
  const playbook = await wiki.getPlaybook("registry");
  if (!playbook) throw new Error("Playbook page not found in wiki.");
  const phases = parsePlaybook(playbook.body);
  const phase1 = phases.find((p) => p.phase === 1);
  const discovery = phase1?.discovery ?? [];
  // Pass a JSON list to the model — compact and unambiguous.
  const discoveryItemsJson = JSON.stringify(
    discovery.map((it) => ({ id: it.id, ask: it.ask, required: it.required, type: it.type })),
    null,
    2,
  );

  const system = buildSystemPrompt({
    projectName: args.projectName,
    workingCase: args.workingCase,
    discoveryItemsJson,
  });
  const userMsg = [
    `Document file name: ${args.fileName}`,
    `Document content (truncated to 80,000 chars if larger):`,
    "----",
    docText,
  ].join("\n");

  const openai = getOpenAI();
  const completion = await openai.chat.completions.create({
    model: MODEL,
    messages: [
      { role: "system", content: system },
      { role: "user", content: userMsg },
    ],
    temperature: 0.1,
    stream: false,
  });
  const responseText = completion.choices[0]?.message?.content ?? "";

  const { tags, remaining } = parseRecordTags(responseText);
  const captured: Record<string, unknown> = {};
  for (const t of tags) {
    // Skip items already in working_case (defensive — the prompt says skip,
    // but we double-check).
    if (Object.prototype.hasOwnProperty.call(args.workingCase, t.id)) continue;
    await setWorkingCaseValue(args.userId, args.projectId, t.id, t.value);
    captured[t.id] = t.value;
  }

  const summary = remaining ||
    (Object.keys(captured).length > 0
      ? `Extracted ${Object.keys(captured).length} answer(s) from \`${args.fileName}\`.`
      : `I scanned \`${args.fileName}\` but didn't find anything that maps to current Discovery items.`);

  return {
    capturedCount: Object.keys(captured).length,
    captured,
    summary,
  };
}
