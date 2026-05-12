/**
 * Activity 5 — review_extension_code.
 *
 * Per-Register LLM review pass. For each Register the codegen produced files
 * for, this calls the build-mode LLM with the file contents + the Discovery
 * spec as ground truth and asks it to list any contract violations via a
 * `submit_findings` tool call.
 *
 * Critical findings abort the phase. Warnings stream to the activity log.
 */

import "server-only";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getLLM, temperatureParam } from "../../llm";
import { appendEvent } from "../../services/buildJobs";
import {
  REVIEW_EXTENSION_SYSTEM_PROMPT,
  buildReviewUserPrompt,
} from "../../prompts/reviewExtension";
import type { RegisterSpec } from "../../prompts/buildExtension";

export interface Finding {
  severity: "critical" | "warning";
  file: string;
  line?: number;
  message: string;
}

export class ReviewFailedError extends Error {
  constructor(public readonly criticals: Finding[]) {
    super(
      `review_extension_code: ${criticals.length} critical finding(s).\n` +
        criticals
          .map((f) => `  • [${f.file}${f.line ? `:${f.line}` : ""}] ${f.message}`)
          .join("\n"),
    );
    this.name = "ReviewFailedError";
  }
}

export interface ReviewExtensionArgs {
  packageRoot: string;
  registers: RegisterSpec[];
  registryMnemonic: string;
  registryMnemonicUnderscored: string;
  jobId: string;
  step: string;
}

export async function reviewExtensionCode(args: ReviewExtensionArgs): Promise<{
  findings: Finding[];
}> {
  const llm = getLLM("build");
  const allFindings: Finding[] = [];

  const submitFindingsTool = {
    type: "function" as const,
    function: {
      name: "submit_findings",
      description:
        "Submit the structured list of findings from your review of the generated files for this Register. Call exactly once. Use an empty findings array if everything looks correct.",
      parameters: {
        type: "object",
        properties: {
          findings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                severity: { type: "string", enum: ["critical", "warning"] },
                file: { type: "string" },
                line: { type: "number" },
                message: { type: "string" },
              },
              required: ["severity", "file", "message"],
            },
          },
        },
        required: ["findings"],
      },
    },
  };

  for (let i = 0; i < args.registers.length; i++) {
    const r = args.registers[i];
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `[${i + 1}/${args.registers.length}] Reviewing generated code for Register "${r.mnemonic}"…`,
    });

    // Read the three per-Register files. Skip review entirely if any are
    // missing — codegen is already a critical failure in that case and
    // would have been caught earlier.
    const filePaths: Record<string, string> = {};
    for (const sub of ["models", "schemas", "services"]) {
      const rel = `register_domain/${sub}/${r.mnemonic.replace(/-/g, "_")}.py`;
      const abs = join(args.packageRoot, rel);
      try {
        filePaths[rel] = await readFile(abs, "utf8");
      } catch (e) {
        allFindings.push({
          severity: "critical",
          file: rel,
          message: `File missing on disk: ${(e as Error).message}`,
        });
      }
    }
    if (Object.keys(filePaths).length === 0) continue;

    const completion = await llm.client.chat.completions.create({
      model: llm.model,
      ...temperatureParam(llm.model, 0.1),
      max_tokens: 4_000,
      tools: [submitFindingsTool],
      tool_choice: { type: "function", function: { name: "submit_findings" } },
      messages: [
        { role: "system", content: REVIEW_EXTENSION_SYSTEM_PROMPT },
        {
          role: "user",
          content: buildReviewUserPrompt({
            registry_mnemonic: args.registryMnemonic,
            registry_mnemonic_underscored: args.registryMnemonicUnderscored,
            register: r,
            files: filePaths,
          }),
        },
      ],
    });

    const message = completion.choices?.[0]?.message;
    const tc = message?.tool_calls?.[0];
    if (!tc || tc.type !== "function" || tc.function.name !== "submit_findings") {
      allFindings.push({
        severity: "warning",
        file: `register_domain/.../<mnemonic>.py (mnemonic=${r.mnemonic})`,
        message: `Review LLM did not call submit_findings; skipping this Register's review. Tool: ${tc?.function?.name ?? "<none>"}, content: ${(message?.content ?? "").slice(0, 120)}`,
      });
      continue;
    }

    let parsed: { findings?: Finding[] };
    try {
      parsed = JSON.parse(tc.function.arguments ?? "{}") as typeof parsed;
    } catch {
      allFindings.push({
        severity: "warning",
        file: `register_domain/.../<mnemonic>.py (mnemonic=${r.mnemonic})`,
        message: `Review LLM submit_findings args were not valid JSON; skipping.`,
      });
      continue;
    }
    const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
    for (const f of findings) {
      // Defensive normalisation — the model occasionally produces lowercase
      // severity-other-than-our-set or omits fields.
      if (f.severity !== "critical" && f.severity !== "warning") continue;
      if (typeof f.file !== "string" || typeof f.message !== "string") continue;
      allFindings.push(f);
    }
  }

  // Stream every finding into the activity log.
  for (const f of allFindings) {
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `${f.severity === "critical" ? "✗" : "⚠"} [${f.file}${f.line ? `:${f.line}` : ""}] ${f.message}`,
      data: { finding: f },
    });
  }

  const criticals = allFindings.filter((f) => f.severity === "critical");
  if (criticals.length > 0) throw new ReviewFailedError(criticals);

  await appendEvent({
    jobId: args.jobId,
    kind: "log",
    step: args.step,
    message: `Review clean. ${allFindings.length} finding(s) total: 0 critical, ${allFindings.length} warning(s).`,
  });
  return { findings: allFindings };
}
