/**
 * Git operations for the build orchestrator. Wraps the `git` CLI; we don't
 * use `simple-git` or similar because the surface here is tiny and shelling
 * out is the path with the lowest dependency surface.
 *
 * Pushes are force-pushes by design: re-running the build rewrites the
 * generated tree wholesale, so the develop branch tracks the latest run
 * exactly. There is no incremental patching.
 */

import "server-only";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

export interface GitCommandOptions {
  cwd: string;
  jobId: string;
  step: string;
  /** Mask appears in event-log messages whenever a substring is found. Used to keep tokens out of the log. */
  mask?: string[];
}

export async function runGit(args: string[], options: GitCommandOptions): Promise<void> {
  const { appendEvent } = await import("../../services/buildJobs");
  const command = ["git", ...args].join(" ");
  const masked = options.mask?.reduce((s, m) => (m ? s.split(m).join("***") : s), command) ?? command;

  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
    const buffer = (label: "stdout" | "stderr") => (chunk: Buffer) => {
      const text = chunk.toString();
      let masked = text;
      for (const m of options.mask ?? []) {
        if (m) masked = masked.split(m).join("***");
      }
      for (const line of masked.split("\n")) {
        if (line.trim()) {
          appendEvent({ jobId: options.jobId, kind: "log", step: options.step, message: line }).catch(
            () => undefined,
          );
        }
      }
      void label;
    };
    child.stdout.on("data", buffer("stdout"));
    child.stderr.on("data", buffer("stderr"));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git ${args[0]} failed (exit ${code}). Command: ${masked}`));
    });
  });
}

/**
 * Initialise a fresh git repo at `dir` on branch `develop`, stage everything,
 * commit, and force-push to `pushUrl`. The push URL embeds an oauth2 token so
 * the orchestrator authenticates without an SSH key on the advisor host;
 * pass it via `mask` so it never appears in the event log.
 */
export async function initCommitAndPush(args: {
  dir: string;
  pushUrl: string;
  pushUrlMaskedToken: string;
  branch?: string;
  commitMessage: string;
  authorName?: string;
  authorEmail?: string;
  jobId: string;
  step: string;
}): Promise<{ sha: string }> {
  const branch = args.branch ?? "develop";
  const cwd = args.dir;
  const opts: GitCommandOptions = {
    cwd,
    jobId: args.jobId,
    step: args.step,
    mask: [args.pushUrlMaskedToken],
  };

  // Wipe any stale .git from prior runs so we start clean.
  await rm(join(cwd, ".git"), { recursive: true, force: true });

  await runGit(["init", "-b", branch], opts);
  await runGit(["config", "user.name", args.authorName ?? "G2P Advisor"], opts);
  await runGit(["config", "user.email", args.authorEmail ?? "advisor@openg2p.org"], opts);
  await runGit(["add", "-A"], opts);
  await runGit(["commit", "-m", args.commitMessage], opts);
  await runGit(["remote", "add", "origin", args.pushUrl], opts);
  await runGit(["push", "--force", "origin", branch], opts);

  // Capture the freshly-committed SHA for the build report.
  const { spawn } = await import("node:child_process");
  const sha = await new Promise<string>((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, "rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out.trim()) : reject(new Error(`git rev-parse failed (exit ${code})`)),
    );
  });
  return { sha };
}
