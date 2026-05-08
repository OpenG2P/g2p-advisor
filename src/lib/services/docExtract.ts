/**
 * Extract plain text from an uploaded requirements document and use the LLM
 * to map any Discovery item answers it contains into the project's
 * working_case. Supports PDF, DOCX, XLSX, TXT, MD.
 *
 * The flow:
 *   1. Read raw file buffer (already in memory — Next.js multipart parsing).
 *   2. Convert to plain text via pdf-parse / mammoth / xlsx / utf-8 decode.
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
import * as XLSX from "xlsx";
import { getLLM, temperatureParam } from "../llm";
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
  /** Contradictions detected during extraction (LLM-flagged, not auto-resolved).
   *  Items in `high`-severity contradictions are deliberately NOT recorded so
   *  the implementer can resolve before any working_case write. */
  contradictions?: ExtractedContradiction[];
}

type FileKind = "pdf" | "docx" | "xlsx" | "text";

const MIME_HANDLERS: Record<string, FileKind> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/msword": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xlsx",
  "text/csv": "xlsx",
  "text/plain": "text",
  "text/markdown": "text",
};

function kindForFile(name: string, mime: string): FileKind | null {
  if (MIME_HANDLERS[mime]) return MIME_HANDLERS[mime];
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".docx") || lower.endsWith(".doc")) return "docx";
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls") || lower.endsWith(".csv")) return "xlsx";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text";
  return null;
}

/** Convert each non-empty sheet to a labelled CSV-like block, concatenated. */
function xlsxToText(buffer: Buffer): string {
  const wb = XLSX.read(buffer, { type: "buffer" });
  const blocks: string[] = [];
  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    if (!sheet) continue;
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false }).trim();
    if (!csv) continue;
    blocks.push(`### Sheet: ${sheetName}\n${csv}`);
  }
  return blocks.join("\n\n");
}

async function extractText(kind: FileKind, buffer: Buffer): Promise<string> {
  if (kind === "pdf") {
    const result = await pdfParse(buffer);
    return result.text;
  }
  if (kind === "docx") {
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  }
  if (kind === "xlsx") {
    return xlsxToText(buffer);
  }
  return buffer.toString("utf8");
}

const RECORD_FENCE_RE = /```g2p-advisor:record\s*([\s\S]*?)```/g;
const CONTRADICTION_FENCE_RE = /```g2p-advisor:contradiction\s*([\s\S]*?)```/g;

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
    `from an uploaded document for project "${args.projectName}".`,
    ``,
    `The document may be ANY shape — a structured requirements spec, a meeting`,
    `transcript, an email thread, an Excel sheet of fields, scattered notes.`,
    `Your job is to extract every Discovery item answer it contains, no matter`,
    `how the information is presented. Read the whole document end to end before`,
    `you decide.`,
    ``,
    `For EVERY Discovery item below where the document supports an answer,`,
    `emit a fenced JSON record tag at the START of your reply:`,
    ``,
    "    ```g2p-advisor:record",
    `    {"id": "<discovery_item_id>", "value": <typed-value>}`,
    "    ```",
    ``,
    `Use the EXACT Discovery item id. The value must match the item's Type`,
    `(string for text/prose; number for number; boolean for boolean; array for`,
    `list; object for classification).`,
    ``,
    `EVIDENCE THRESHOLD — important:`,
    `- The document does NOT have to use the same wording as the Discovery item.`,
    `  Map by meaning. Example: a meeting note saying "we'll start with about`,
    `  500k records, growing to 2M in five years" answers BOTH \`record_scale_current\``,
    `  AND \`record_scale_5_year_estimate\`.`,
    `- Inferred answers from clear context are FINE. Example: "Aadhaar will be the`,
    `  ID we verify against" answers \`has_foundational_id = true\` AND`,
    `  \`foundational_id_name = "Aadhaar"\`. You do not need an explicit`,
    `  "do you have a foundational ID? yes" sentence.`,
    `- BUT — if the document only hints OR you'd be guessing, leave the item out.`,
    `  Better to surface the gap than to invent. (Contradictions are different —`,
    `  see below.)`,
    `- Tabular data (Excel sheets) often carries structured answers in cell`,
    `  pairs ("ID system: Aadhaar", "Approver workflow: 2-stage"). Extract them.`,
    ``,
    `CONTRADICTIONS — flag, don't silently pick:`,
    ``,
    `When you find that the document gives DIFFERENT values for the same Discovery`,
    `item in different places (internal contradiction), OR when the document's`,
    `value DIFFERS from a value already present in working_case (vs_working_case`,
    `contradiction), emit a fenced JSON contradiction tag — DO NOT just pick one`,
    `value silently:`,
    ``,
    "    ```g2p-advisor:contradiction",
    `    {`,
    `      "kind": "internal" | "vs_working_case",`,
    `      "items_affected": ["<discovery_item_id>", ...],`,
    `      "claim_a": { "source": "<where in doc>", "value": <value> },`,
    `      "claim_b": { "source": "<where in doc OR working_case>", "value": <value> },`,
    `      "severity": "high" | "medium" | "low",`,
    `      "suggested_resolution": "<one sentence telling the user what to do>"`,
    `    }`,
    "    ```",
    ``,
    `Severity rubric:`,
    `- HIGH = required item, values directly conflict, no clear winner. Recording`,
    `  either could be wrong. Example: country = "Ethiopia" on page 3 but "Kenya"`,
    `  on page 5; or working_case has functional_id_length=12 and the new doc says 10.`,
    `- MEDIUM = ambiguity / approximation conflict where you have a reasonable best`,
    `  guess. Example: "approximately 500K" vs "exactly 487,000" → record 487,000`,
    `  but flag for review.`,
    `- LOW = wording / unit drift; either value lands in the right place.`,
    ``,
    `Recording policy when there is a contradiction:`,
    `- HIGH severity → DO NOT emit a record tag for the affected item(s). The user`,
    `  must resolve the conflict before we save anything. Emit ONLY the contradiction`,
    `  tag.`,
    `- MEDIUM severity → emit a record tag with your best-guess value AND the`,
    `  contradiction tag. The runtime will mark the record as needs-review.`,
    `- LOW severity → emit a record tag normally; emit the contradiction tag only`,
    `  if the disagreement is worth surfacing.`,
    ``,
    `Rules:`,
    `- Do NOT re-record items already in working_case if the value matches; just`,
    `  skip silently. (Different values trigger the vs_working_case contradiction`,
    `  flow above — never silently overwrite.)`,
    `- For conditional follow-ups, only record them if the parent answer is`,
    `  satisfied (either already captured or being captured in this pass).`,
    `- After all the record + contradiction tags, write a SHORT human-readable`,
    `  summary (3-6 sentences) of what you captured AND what the document partially`,
    `  or ambiguously addressed but you didn't record. If contradictions were found,`,
    `  call them out clearly: "I found N contradictions — please review them below`,
    `  and tell me which value is correct." Group by area; do NOT list every item.`,
    `  End by naming any 2-3 highest-value Discovery areas the document did NOT`,
    `  cover, so the user knows what to follow up on.`,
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

export interface ExtractedContradiction {
  kind: "internal" | "vs_working_case" | string;
  items_affected: string[];
  claim_a: { source: string; value: unknown };
  claim_b: { source: string; value: unknown };
  severity: "high" | "medium" | "low" | string;
  suggested_resolution: string;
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

function parseContradictionTags(text: string): {
  contradictions: ExtractedContradiction[];
  remaining: string;
} {
  const contradictions: ExtractedContradiction[] = [];
  for (const m of text.matchAll(CONTRADICTION_FENCE_RE)) {
    try {
      const raw = JSON.parse(m[1].trim()) as Partial<ExtractedContradiction> & {
        items_affected?: unknown;
      };
      const items = Array.isArray(raw.items_affected)
        ? raw.items_affected.filter((s): s is string => typeof s === "string")
        : [];
      if (items.length === 0) continue;
      contradictions.push({
        kind: typeof raw.kind === "string" ? raw.kind : "internal",
        items_affected: items,
        claim_a: raw.claim_a ?? { source: "(unspecified)", value: null },
        claim_b: raw.claim_b ?? { source: "(unspecified)", value: null },
        severity: typeof raw.severity === "string" ? raw.severity.toLowerCase() : "medium",
        suggested_resolution:
          typeof raw.suggested_resolution === "string" ? raw.suggested_resolution : "",
      });
    } catch {
      // skip malformed
    }
  }
  const remaining = text.replace(CONTRADICTION_FENCE_RE, "").trim();
  return { contradictions, remaining };
}

function formatContradictionForUI(c: ExtractedContradiction): string {
  const items = c.items_affected.map((id) => `\`${id}\``).join(", ");
  const sevBadge =
    c.severity === "high" ? "⚠️ HIGH" : c.severity === "medium" ? "MEDIUM" : "low";
  const a = `**${c.claim_a.source}** says \`${JSON.stringify(c.claim_a.value)}\``;
  const b = `**${c.claim_b.source}** says \`${JSON.stringify(c.claim_b.value)}\``;
  const resolution = c.suggested_resolution ? `\n  - _Suggested:_ ${c.suggested_resolution}` : "";
  return `- **${sevBadge}** on ${items}\n  - ${a}\n  - ${b}${resolution}`;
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
      `Unsupported file type: ${args.fileName} (${args.fileMime}). Supported: PDF, DOCX, XLSX, CSV, TXT, MD.`,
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

  const llm = getLLM("project");
  const completion = await llm.client.chat.completions.create({
    model: llm.model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: userMsg },
    ],
    ...temperatureParam(llm.model, 0.1),
    stream: false,
  });
  const responseText = completion.choices[0]?.message?.content ?? "";

  // Parse contradictions FIRST so we know which item ids to gate from
  // recording. The contradiction tags survive the strip; record tags do too.
  // Both regexes are run on the original responseText.
  const { contradictions } = parseContradictionTags(responseText);
  const { tags, remaining: prelimRemaining } = parseRecordTags(responseText);

  // Items that appear in any HIGH-severity contradiction must NOT be auto-
  // recorded — the implementer needs to resolve which value is correct first.
  const blockedFromRecording = new Set<string>();
  for (const c of contradictions) {
    if (c.severity === "high") {
      for (const id of c.items_affected) blockedFromRecording.add(id);
    }
  }

  const captured: Record<string, unknown> = {};
  const skippedDueToContradiction: string[] = [];
  const skippedDueToWorkingCaseMatch: string[] = [];
  for (const t of tags) {
    if (blockedFromRecording.has(t.id)) {
      skippedDueToContradiction.push(t.id);
      continue;
    }
    // Defensive: same value already in working_case → silent skip. Different
    // value should have triggered a vs_working_case contradiction (handled
    // above); a record arriving without a contradiction means the LLM
    // decided the values match.
    if (Object.prototype.hasOwnProperty.call(args.workingCase, t.id)) {
      skippedDueToWorkingCaseMatch.push(t.id);
      continue;
    }
    await setWorkingCaseValue(args.userId, args.projectId, t.id, t.value);
    captured[t.id] = t.value;
  }

  // Strip both tag types from the prose summary (the user shouldn't see the
  // raw tags — only the formatted contradictions list we add below).
  const proseSummary = prelimRemaining.replace(CONTRADICTION_FENCE_RE, "").trim();

  // Build the final summary: prose + an explicit contradictions block (if any).
  const summaryParts: string[] = [];
  summaryParts.push(
    proseSummary ||
      (Object.keys(captured).length > 0
        ? `Extracted ${Object.keys(captured).length} answer(s) from \`${args.fileName}\`.`
        : `I scanned \`${args.fileName}\` but didn't find anything that maps to current Discovery items.`),
  );
  if (contradictions.length > 0) {
    const high = contradictions.filter((c) => c.severity === "high");
    const med = contradictions.filter((c) => c.severity === "medium");
    const low = contradictions.filter((c) => c.severity === "low");
    summaryParts.push("");
    summaryParts.push(`---`);
    summaryParts.push(
      `**Contradictions found (${contradictions.length}).** ` +
        (high.length > 0
          ? `${high.length} HIGH-severity item(s) were NOT recorded — please tell me which value is correct in your next reply.`
          : `Please review and confirm.`),
    );
    if (high.length > 0) {
      summaryParts.push("");
      summaryParts.push(`**High severity (not recorded):**`);
      for (const c of high) summaryParts.push(formatContradictionForUI(c));
    }
    if (med.length > 0) {
      summaryParts.push("");
      summaryParts.push(`**Medium severity (recorded best guess; flagged for review):**`);
      for (const c of med) summaryParts.push(formatContradictionForUI(c));
    }
    if (low.length > 0) {
      summaryParts.push("");
      summaryParts.push(`**Low severity (recorded; FYI):**`);
      for (const c of low) summaryParts.push(formatContradictionForUI(c));
    }
  }
  const summary = summaryParts.join("\n");

  console.log(
    `[docExtract] file=${args.fileName} project=${args.projectId} ` +
      `recorded=${Object.keys(captured).length} ` +
      `skipped_contradiction=${skippedDueToContradiction.length} ` +
      `skipped_existing=${skippedDueToWorkingCaseMatch.length} ` +
      `contradictions=${contradictions.length} ` +
      `(high=${contradictions.filter((c) => c.severity === "high").length}, ` +
      `medium=${contradictions.filter((c) => c.severity === "medium").length}, ` +
      `low=${contradictions.filter((c) => c.severity === "low").length})`,
  );

  return {
    capturedCount: Object.keys(captured).length,
    captured,
    summary,
    contradictions: contradictions.length > 0 ? contradictions : undefined,
  };
}
