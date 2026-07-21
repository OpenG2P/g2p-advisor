/**
 * One-shot text generation via the local `claude` CLI (subscription auth).
 *
 * Used by OFFLINE tooling in the advisor repo that is NOT simulating a live
 * advisor reply — e.g. the persona harness's critic. Per the provider rule:
 * Claude CLI for everything; the OpenRouter API only for the answerer step that
 * must reproduce what a real advisor user would get. This helper is the CLI
 * side of that split. Mirrors g2p-wiki tools/src/util/llm.ts.
 */

import { spawn } from "node:child_process";

export interface ClaudeCliOptions {
  system: string;
  user: string;
  /** Claude model or alias (e.g. "sonnet", "claude-sonnet-4-6"). */
  model?: string;
}

interface ClaudeJsonResult {
  result?: string;
  is_error?: boolean;
}

export async function claudeGenerate(opts: ClaudeCliOptions): Promise<string> {
  const model = opts.model || process.env.CLAUDE_MODEL || "sonnet";
  const args = ["-p", "--model", model, "--append-system-prompt", opts.system, "--output-format", "json"];

  // Strip API-key env so the CLI always uses subscription (OAuth) auth — a stale
  // ANTHROPIC_API_KEY in .env would otherwise be picked up and 401.
  const childEnv = { ...process.env };
  delete childEnv.ANTHROPIC_API_KEY;
  delete childEnv.ANTHROPIC_AUTH_TOKEN;

  return await new Promise<string>((resolve, reject) => {
    const child = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`claude CLI exited ${code}. stderr: ${stderr.trim().slice(0, 300)}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as ClaudeJsonResult;
        if (parsed.is_error) {
          reject(new Error(`claude CLI error result: ${stdout.slice(0, 300)}`));
          return;
        }
        resolve(parsed.result ?? "");
      } catch {
        reject(new Error(`claude CLI output not JSON: ${stdout.slice(0, 300)}`));
      }
    });
    child.stdin.write(opts.user);
    child.stdin.end();
  });
}
