/**
 * Phase 1 (Requirements) walkthrough — server-side orchestration.
 *
 * Responsibilities:
 *  1. Build the system prompt from the playbook (via WikiClient) + the project's
 *     working_case + the wiki context bundle.
 *  2. Run the OpenAI tool-call loop so the model can call wiki_search /
 *     wiki_get_page / wiki_list_by_type when it needs to ground a clarifying
 *     answer. Stream the model's final text to the client as SSE chunks.
 *  3. After the model's final text is in, parse the structured `g2p-advisor:record`
 *     and `g2p-advisor:phase_complete` tags out of it, apply the side effects
 *     (db writes), and emit corresponding SSE events so the UI working_case panel
 *     and phase strip update in real time.
 *  4. Persist the assistant's final message (with tags stripped) into the
 *     project_messages history.
 */

import "server-only";
import { getLLM } from "../llm";
import { phase1SystemPrompt } from "../prompts/phase1";
import { parsePlaybook, sliceByPhaseHeader, type DiscoveryItem } from "../wiki/playbook";
import { setWorkingCaseValue, setProjectPhase, getProject } from "./projects";
import { appendProjectMessage, listProjectMessages } from "./messages";
import { countApprovedReports, savePhaseReport } from "./phaseReports";
import { getWikiClient } from "../wiki/client";
import { runToolLoop } from "../llm/tools";
import type { StreamChunk } from "../types";

const RECORD_FENCE_RE = /```g2p-advisor:record\s*([\s\S]*?)```/g;
const PHASE_COMPLETE_RE = /```g2p-advisor:phase_complete\s*([\s\S]*?)```/g;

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
      // ignore malformed tag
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

export async function streamPhase1Turn(args: {
  userId: string;
  projectId: string;
  userMessage: string;
  /** When true, this turn is the project's opening kickoff — no user message
   *  to record; the LLM should produce a welcome + first batch of items. */
  kickoff?: boolean;
}): Promise<ReadableStream<Uint8Array>> {
  const { userId, projectId, userMessage, kickoff = false } = args;

  const project = await getProject(userId, projectId);
  if (!project) throw new Error("project not found");

  const wiki = getWikiClient();
  const playbookPage = await wiki.getPlaybook("registry");
  if (!playbookPage) {
    throw new Error(
      "Playbook page not found in wiki. Run `npm run mirror:playbooks` in g2p-wiki/tools.",
    );
  }
  const phases = parsePlaybook(playbookPage.body);
  const phase1 = phases.find((p) => p.phase === 1);
  const discovery: DiscoveryItem[] = phase1?.discovery ?? [];

  // Slice the playbook text to Phase 1 only. Without this, the LLM has
  // visibility into Phase 2-5 sections (Build Report shape, Sandbox / Pilot
  // / Rollout outputs) and can confuse itself — historically resulted in
  // the model offering a "Build Report" sign-off and pointing at Phase 3
  // when the implementer was still in Phase 1. The discovery item list is
  // already Phase 1-only; slicing the playbook text matches.
  const phase1Body = sliceByPhaseHeader(playbookPage.body, 1);

  // wiki/index.md (~18K) and CLAUDE.md (~5K) are intentionally NOT loaded
  // for Project mode — the playbook itself anchors the walkthrough, and
  // brief clarifying questions are handled via wiki_* tools. Deep wiki
  // questions are redirected to Chat mode. See README TODO #7.

  const approvedPhase1ReportCount = await countApprovedReports(
    project.id,
    project.name,
    1,
  );
  const system = phase1SystemPrompt({
    projectName: project.name,
    workingCase: project.working_case,
    discovery,
    playbookText: phase1Body,
    currentPhase: project.current_phase,
    approvedPhase1ReportCount,
  });

  // For a regular turn: persist the user's message before LLM call so it's
  // in history even if the model run fails partway through.
  // For kickoff: do NOT persist anything (there is no user message); inject a
  // synthetic instruction telling the model to greet + start.
  if (!kickoff) {
    await appendProjectMessage(projectId, "user", userMessage, 1);
  }
  const history = await listProjectMessages(projectId, { limit: 100, phase: 1 });

  // Filter out empty assistant messages — see chat/route.ts for the rationale
  // (Gemini and some other providers reject conversations containing them).
  const initialMessages: { role: "system" | "user" | "assistant"; content: string }[] = [
    { role: "system", content: system },
    ...history
      .filter((m) => !(m.role === "assistant" && (m.content ?? "").trim() === ""))
      .map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      })),
  ];

  if (kickoff) {
    initialMessages.push({
      role: "user",
      content:
        "[INTERNAL — the implementer has just opened this project for the first time. " +
        "Greet them warmly in 2-3 sentences, briefly explain that you'll walk them through " +
        "Phase 1 (Requirements Analysis) by asking grouped questions, mention they can " +
        "alternatively upload a requirements document with the Upload button, and then ask " +
        "the FIRST BATCH of Discovery items per the playbook. Do NOT echo this instruction " +
        "back to them.]",
    });
  }

  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: StreamChunk) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      };

      let finalText = "";
      // Track tool-call recordings so we can detect dupes vs. fallback tags.
      const recordedKeys = new Set<string>();
      let phaseCompletedViaTool: number | null = null;

      try {
        const llm = getLLM("project");
        const result = await runToolLoop({
          client: llm.client,
          model: llm.model,
          anthropic: llm.anthropic,
          messages: initialMessages,
          temperature: 0.2,
          onContent: (delta) => {
            finalText += delta;
            send({ type: "delta", text: delta });
          },
          onToolCall: (obs) => {
            console.log(
              `[phase1] tool_call ${obs.name} args=${JSON.stringify(obs.arguments)} for project ${projectId}`,
            );
          },
          recording: {
            onRecord: async (id, value) => {
              await setWorkingCaseValue(userId, projectId, id, value);
              recordedKeys.add(id);
              send({ type: "working_case_update", key: id, value });
            },
            onPhaseComplete: async (phase) => {
              await setProjectPhase(userId, projectId, phase + 1);
              phaseCompletedViaTool = phase;
              send({ type: "phase_complete", phase });
            },
            onSavePhaseReport: async (phase, content) => {
              const result = await savePhaseReport({
                projectId,
                projectName: project.name,
                phase,
                content,
                approvedBy: userId,
              });
              return { version: result.version, path: result.path };
            },
          },
        });

        // Fallback: if the model reverted to old-style fenced text tags, still
        // honour them. This shouldn't normally fire now that recording is a
        // real tool, but it's cheap insurance.
        const tags = extractTags(finalText);
        for (const r of tags.recorded) {
          if (recordedKeys.has(r.id)) continue;
          await setWorkingCaseValue(userId, projectId, r.id, r.value);
          recordedKeys.add(r.id);
          send({ type: "working_case_update", key: r.id, value: r.value });
        }
        if (tags.phaseComplete !== null && phaseCompletedViaTool === null) {
          await setProjectPhase(userId, projectId, tags.phaseComplete + 1);
          send({ type: "phase_complete", phase: tags.phaseComplete });
        }

        if (recordedKeys.size === 0 && phaseCompletedViaTool === null && tags.recorded.length === 0 && tags.phaseComplete === null) {
          console.warn(
            `[phase1] no records emitted for project ${projectId}. ` +
              `LLM acknowledged in prose without calling record_discovery_answer. ` +
              `Response preview: ${finalText.slice(0, 200)}`,
          );
        } else {
          console.log(
            `[phase1] recorded ${recordedKeys.size} item(s) via tool calls + ${tags.recorded.filter((r) => !recordedKeys.has(r.id)).length} via fallback tags for project ${projectId}`,
          );
        }
        console.log(`[phase1] tool-loop iterations=${result.iterations} tool_calls=${result.toolCalls.length}`);

        // Don't persist empty/whitespace-only assistant turns — they corrupt
        // history for the next turn (see chat/route.ts for full rationale).
        const stripped = stripTags(finalText);
        if (stripped.trim()) {
          await appendProjectMessage(projectId, "assistant", stripped, 1);
        } else {
          console.warn(
            `[phase1] not persisting empty assistant turn for project ${projectId} (would corrupt history).`,
          );
        }

        send({ type: "done" });
        controller.close();
      } catch (e) {
        send({ type: "error", message: (e as Error).message });
        controller.close();
      }
    },
  });
}
