/**
 * Phase 1 (Requirements) walkthrough — server-side orchestration.
 *
 * Responsibilities:
 *  1. Build the system prompt from playbook + working_case.
 *  2. Stream the OpenAI response back to the client as SSE chunks.
 *  3. As the model emits structured tags (record_answer / phase_complete),
 *     parse them out, apply side-effects (db writes), and emit corresponding
 *     SSE events to the client so the UI can update the working_case panel
 *     and phase strip in real time.
 *  4. Strip the structured tags from the visible assistant text so the user
 *     only sees prose.
 */

import "server-only";
import { getOpenAI, MODEL } from "../openai";
import { phase1SystemPrompt } from "../prompts/phase1";
import { parsePlaybook, type DiscoveryItem } from "../wiki/playbook";
import { readPlaybookRaw, readWikiContextBundle } from "../wiki/reader";
import { setWorkingCaseValue, setProjectPhase, getProject } from "./projects";
import { appendProjectMessage, listProjectMessages } from "./messages";
import type { StreamChunk } from "../types";

const RECORD_FENCE_RE = /```g2p-advisor:record\s*([\s\S]*?)```/g;
const PHASE_COMPLETE_RE = /```g2p-advisor:phase_complete\s*([\s\S]*?)```/g;

/** Strip tags + their fence wrappers from displayed text. */
function stripTags(text: string): string {
  return text.replace(RECORD_FENCE_RE, "").replace(PHASE_COMPLETE_RE, "").trim();
}

interface ApplyTagsResult {
  recorded: { id: string; value: unknown }[];
  phaseComplete: number | null;
}

function extractTags(text: string): ApplyTagsResult {
  const recorded: { id: string; value: unknown }[] = [];
  let phaseComplete: number | null = null;

  for (const m of text.matchAll(RECORD_FENCE_RE)) {
    try {
      const obj = JSON.parse(m[1].trim()) as { id?: string; value?: unknown };
      if (typeof obj.id === "string") recorded.push({ id: obj.id, value: obj.value });
    } catch {
      // ignore malformed tag — caller can decide what to do
    }
  }
  for (const m of text.matchAll(PHASE_COMPLETE_RE)) {
    try {
      const obj = JSON.parse(m[1].trim()) as { phase?: number };
      if (typeof obj.phase === "number") phaseComplete = obj.phase;
    } catch {
      // ignore
    }
  }
  return { recorded, phaseComplete };
}

/**
 * Build the SSE stream for a Phase 1 turn. Caller passes the userId,
 * projectId, and the user message; we handle history loading, prompt
 * construction, OpenAI streaming, tag extraction, db writes, and SSE framing.
 */
export async function streamPhase1Turn(args: {
  userId: string;
  projectId: string;
  userMessage: string;
}): Promise<ReadableStream<Uint8Array>> {
  const { userId, projectId, userMessage } = args;

  const project = await getProject(userId, projectId);
  if (!project) throw new Error("project not found");

  const playbookText = await readPlaybookRaw();
  const phases = parsePlaybook(playbookText);
  const phase1 = phases.find((p) => p.phase === 1);
  const discovery: DiscoveryItem[] = phase1?.discovery ?? [];

  // Wiki grounding for off-topic OpenG2P questions during the walkthrough.
  const { claudeMd, index: wikiIndex } = await readWikiContextBundle();

  const system = phase1SystemPrompt({
    projectName: project.name,
    workingCase: project.working_case,
    discovery,
    playbookText,
    claudeMd,
    wikiIndex,
  });

  // Persist the user's message before we call the LLM, so it's in history
  // even if the model run fails partway.
  await appendProjectMessage(projectId, "user", userMessage);
  const history = await listProjectMessages(projectId, 100);

  const openai = getOpenAI();
  const messages = [
    { role: "system" as const, content: system },
    ...history.map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
  ];

  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: StreamChunk) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      };

      let fullText = "";

      try {
        const completion = await openai.chat.completions.create({
          model: MODEL,
          messages,
          stream: true,
          temperature: 0.2,
        });

        for await (const part of completion) {
          const delta = part.choices[0]?.delta?.content ?? "";
          if (delta) {
            fullText += delta;
            send({ type: "delta", text: delta });
          }
        }

        // Once the response is complete, parse out the structured tags and
        // apply side effects + emit corresponding SSE events.
        const tags = extractTags(fullText);

        // Log what we extracted (or didn't) so prompt-following bugs are
        // diagnosable. Without this, "the panel didn't update" is opaque.
        if (tags.recorded.length === 0 && tags.phaseComplete === null) {
          console.warn(
            `[phase1] no tags extracted from assistant response for project ${projectId}. ` +
              `LLM may have acknowledged in prose without emitting g2p-advisor:record. ` +
              `Response preview: ${fullText.slice(0, 200)}`,
          );
        } else {
          console.log(
            `[phase1] extracted ${tags.recorded.length} record(s) and ${tags.phaseComplete !== null ? 1 : 0} phase_complete for project ${projectId}: ` +
              `${tags.recorded.map((r) => `${r.id}=${JSON.stringify(r.value)}`).join(", ")}`,
          );
        }

        for (const r of tags.recorded) {
          await setWorkingCaseValue(userId, projectId, r.id, r.value);
          send({ type: "working_case_update", key: r.id, value: r.value });
        }
        if (tags.phaseComplete !== null) {
          await setProjectPhase(userId, projectId, tags.phaseComplete + 1);
          send({ type: "phase_complete", phase: tags.phaseComplete });
        }

        // Persist the assistant message (with tags stripped, so the UI
        // history reload doesn't display them).
        await appendProjectMessage(projectId, "assistant", stripTags(fullText));

        send({ type: "done" });
        controller.close();
      } catch (e) {
        send({ type: "error", message: (e as Error).message });
        controller.close();
      }
    },
  });
}
