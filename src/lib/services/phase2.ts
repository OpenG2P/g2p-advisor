/**
 * Phase 2 (Build) walkthrough — server-side orchestration.
 *
 * Mirrors phase1.ts structurally, but:
 *   - filters the playbook to Phase 2 Discovery items only
 *   - injects a snapshot of the project's most recent build_jobs row + recent
 *     events so the LLM knows what stage of the build flow we're in
 *   - the build itself is NOT triggered from chat (the user clicks Start
 *     build in the panel) — the chat collects inputs, then waits for the
 *     panel to drive the orchestrator, then synthesises the Build Report
 *     and runs the sign-off flow on success
 */

import "server-only";
import { getLLM } from "../llm";
import { phase2SystemPrompt, type BuildJobSnapshot } from "../prompts/phase2";
import { parsePlaybook, sliceByPhaseHeader, type DiscoveryItem } from "../wiki/playbook";
import { setWorkingCaseValue, setProjectPhase, getProject } from "./projects";
import { appendProjectMessage, listProjectMessages } from "./messages";
import { savePhaseReport } from "./phaseReports";
import { getCurrentBuildJob } from "./buildJobs";
import { getWikiClient } from "../wiki/client";
import { runToolLoop } from "../llm/tools";
import type { StreamChunk } from "../types";

export async function streamPhase2Turn(args: {
  userId: string;
  projectId: string;
  userMessage: string;
  /** First-message-on-Phase-2 kickoff. */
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
  const phase2 = phases.find((p) => p.phase === 2);
  const discovery: DiscoveryItem[] = phase2?.discovery ?? [];

  // Slice the playbook text down to just Phase 2's section so the model
  // doesn't read other phases' Output specs and conflate them. Phase 2
  // starts at "## Phase 2:" and ends just before "## Phase 3:" (or end of
  // document if Phase 3 hasn't been written yet).
  const phase2Body = sliceByPhaseHeader(playbookPage.body, 2);

  // Build job snapshot — feeds the prompt's stage-detection logic.
  const job = await getCurrentBuildJob(project.id);
  const buildJob: BuildJobSnapshot = job
    ? {
        status: job.status,
        current_step: job.current_step,
        error_message: job.error_message,
        artifacts: job.artifacts,
      }
    : { status: "none", current_step: null, error_message: null, artifacts: {} };

  const system = phase2SystemPrompt({
    projectName: project.name,
    workingCase: project.working_case,
    discovery,
    playbookText: phase2Body,
    buildJob,
    currentPhase: project.current_phase,
  });

  if (!kickoff) {
    await appendProjectMessage(projectId, "user", userMessage, 2);
  }
  const history = await listProjectMessages(projectId, { limit: 100, phase: 2 });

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
        "[INTERNAL — the implementer has just opened Phase 2 (Build) for the first time. " +
        "Greet them in 1-2 sentences, briefly explain that you'll collect the build inputs " +
        "first (Discovery items specific to the build), and then they'll click Start build in " +
        "the panel on the right. Then ask the FIRST BATCH of unanswered Phase 2 Discovery " +
        "items per the rules. Do NOT echo this instruction back.]",
    });
  }

  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: StreamChunk) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      };

      let finalText = "";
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
              `[phase2] tool_call ${obs.name} args=${JSON.stringify(obs.arguments)} for project ${projectId}`,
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

        console.log(
          `[phase2] recorded=${recordedKeys.size} phase_complete=${phaseCompletedViaTool ?? "none"} ` +
            `iterations=${result.iterations} tool_calls=${result.toolCalls.length} for project ${projectId}`,
        );

        const trimmed = finalText.trim();
        if (trimmed) {
          await appendProjectMessage(projectId, "assistant", finalText, 2);
        } else {
          console.warn(
            `[phase2] not persisting empty assistant turn for project ${projectId}.`,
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

