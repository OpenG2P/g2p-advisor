/**
 * Activity 12 — run_smoke_tests.
 *
 * Sets up a Python venv (cached across runs at <workspace>/.test-venv/),
 * installs the generated test suite's `requirements.txt`, then runs
 * `pytest tests/` against the sandbox brought up in Activity 11. Captures
 * the JUnit XML output and surfaces failure summaries to the activity log.
 */

import "server-only";
import { spawn } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { appendEvent } from "../../services/buildJobs";

export class SmokeTestsFailedError extends Error {}

export interface RunSmokeTestsArgs {
  /** The deployment workspace root (contains tests/). */
  deploymentRoot: string;
  /** A persistent dir to host the venv. Avoids re-installing pip deps every run. */
  venvDir: string;
  jobId: string;
  step: string;
}

export interface SmokeResult {
  passed: number;
  failed: number;
  skipped: number;
  durationSeconds: number;
}

export async function runSmokeTests(args: RunSmokeTestsArgs): Promise<SmokeResult> {
  const testsDir = join(args.deploymentRoot, "tests");
  const requirements = join(testsDir, "requirements.txt");
  const junitPath = join(testsDir, "junit.xml");

  // 1. Create or reuse the venv. `python -m venv` is idempotent.
  await mkdir(args.venvDir, { recursive: true });
  const venvExists = await fileExists(join(args.venvDir, "bin", "python"));
  if (!venvExists) {
    await runStream("python3", ["-m", "venv", args.venvDir], args.deploymentRoot, args);
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `Created Python venv at ${args.venvDir}.`,
    });
  } else {
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `Reusing existing Python venv at ${args.venvDir}.`,
    });
  }
  const venvPython = join(args.venvDir, "bin", "python");
  const venvPip = join(args.venvDir, "bin", "pip");
  const venvPytest = join(args.venvDir, "bin", "pytest");

  // 2. Install requirements (pip is fast on cache hits).
  await runStream(
    venvPip,
    ["install", "--quiet", "--disable-pip-version-check", "-r", requirements],
    args.deploymentRoot,
    args,
  );
  // Playwright browsers download is the slow bit; only run the install step.
  await runStream(
    venvPython,
    ["-m", "playwright", "install", "--with-deps", "chromium"],
    args.deploymentRoot,
    args,
  ).catch(async (e) => {
    // `--with-deps` requires sudo on Linux. Fall back to plain install.
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `playwright install --with-deps failed (${(e as Error).message}); falling back to plain install.`,
    });
    await runStream(venvPython, ["-m", "playwright", "install", "chromium"], args.deploymentRoot, args);
  });

  // 3. Run pytest. Don't bail on non-zero exit — we want to parse the JUnit
  //    XML for a structured summary regardless.
  const startedAt = Date.now();
  const exitCode = await runStreamCapturingExit(
    venvPytest,
    ["tests/", "-v", "--tb=short", `--junitxml=${junitPath}`],
    args.deploymentRoot,
    args,
  );
  const durationSeconds = Math.round((Date.now() - startedAt) / 1000);

  // 4. Parse JUnit XML for the structured summary.
  let summary: SmokeResult = { passed: 0, failed: 0, skipped: 0, durationSeconds };
  try {
    summary = parseJunitSummary(await readFile(junitPath, "utf8"), durationSeconds);
  } catch (e) {
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `JUnit XML parse failed: ${(e as Error).message}. Relying on pytest exit code.`,
    });
  }

  await appendEvent({
    jobId: args.jobId,
    kind: "log",
    step: args.step,
    message: `Smoke tests: ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped (${durationSeconds}s).`,
    data: summary as unknown as Record<string, unknown>,
  });

  if (exitCode !== 0 || summary.failed > 0) {
    throw new SmokeTestsFailedError(
      `Smoke tests failed: ${summary.failed} failure(s), ${summary.passed} passed. See ${junitPath} for details.`,
    );
  }

  return summary;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort JUnit summary parser. Pytest emits one or more <testsuite>
 * elements with `tests`, `failures`, `errors`, `skipped` attributes. We
 * sum across all suites.
 */
function parseJunitSummary(xml: string, durationSeconds: number): SmokeResult {
  const suiteRe = /<testsuite\s+([^>]+)>/g;
  let total = 0;
  let failures = 0;
  let errors = 0;
  let skipped = 0;
  let m: RegExpExecArray | null;
  while ((m = suiteRe.exec(xml)) !== null) {
    const attrs = m[1];
    total += intAttr(attrs, "tests");
    failures += intAttr(attrs, "failures");
    errors += intAttr(attrs, "errors");
    skipped += intAttr(attrs, "skipped");
  }
  return {
    passed: Math.max(0, total - failures - errors - skipped),
    failed: failures + errors,
    skipped,
    durationSeconds,
  };
}

function intAttr(attrs: string, name: string): number {
  const m = new RegExp(`${name}="(\\d+)"`).exec(attrs);
  return m ? parseInt(m[1], 10) : 0;
}

async function runStream(
  command: string,
  cmdArgs: string[],
  cwd: string,
  args: RunSmokeTestsArgs,
): Promise<void> {
  const code = await runStreamCapturingExit(command, cmdArgs, cwd, args);
  if (code !== 0) {
    throw new Error(`${command} ${cmdArgs[0] ?? ""} exited with code ${code}`);
  }
}

async function runStreamCapturingExit(
  command: string,
  cmdArgs: string[],
  cwd: string,
  args: RunSmokeTestsArgs,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, cmdArgs, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const sink = (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim()) {
          appendEvent({ jobId: args.jobId, kind: "log", step: args.step, message: line }).catch(
            () => undefined,
          );
        }
      }
    };
    child.stdout?.on("data", sink);
    child.stderr?.on("data", sink);
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}
