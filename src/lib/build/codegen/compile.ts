/**
 * Local compile + lint passes that run between codegen and `git push`.
 *
 * The intent is to catch the cheap class of codegen mistakes (Python syntax
 * errors, malformed YAML, broken Helm templates) in seconds on the advisor
 * host instead of minutes via GitLab CI. Anything that requires a container
 * build to surface (system deps, image base mismatches) still has to wait
 * for the docker-build step.
 *
 * Tools used (must be on the advisor host PATH):
 *   - python3       — `python -m py_compile <file>` syntax check
 *   - helm          — `helm lint` on the wrapper chart (best-effort; warns if missing)
 *   - python3 -c "import yaml" — yaml.safe_load probe on every YAML file
 */

import "server-only";
import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import yaml from "js-yaml";
import { appendEvent } from "../../services/buildJobs";

class CompileError extends Error {}

interface CompileOptions {
  jobId: string;
  step: string;
  /** Maximum tail of the captured error output to surface in the event log. */
  maxErrorChars?: number;
}

const PYTHON_BIN = process.env.PYTHON_BIN ?? "python3";
const HELM_BIN = process.env.HELM_BIN ?? "helm";

/** Compile every .py file in the extension package via `python -m py_compile`. */
export async function compileExtension(
  packageRoot: string,
  options: CompileOptions,
): Promise<void> {
  const pyFiles = await listFiles(packageRoot, (n) => n.endsWith(".py"));
  if (pyFiles.length === 0) {
    throw new CompileError(`compile_extension: no .py files found under ${packageRoot}`);
  }
  await appendEvent({
    jobId: options.jobId,
    kind: "log",
    step: options.step,
    message: `Compiling ${pyFiles.length} Python file(s)…`,
  });

  // py_compile takes any number of files at once. Doing them all in one
  // process is much faster than spawning per file. On error it prints the
  // failing file's path + traceback to stderr.
  const { code, stdout, stderr } = await runCapture(PYTHON_BIN, ["-m", "py_compile", ...pyFiles]);
  if (code !== 0) {
    const tail = (stderr || stdout).slice(-(options.maxErrorChars ?? 4_000));
    await appendEvent({
      jobId: options.jobId,
      kind: "log",
      step: options.step,
      message: `python -m py_compile failed:\n${tail}`,
      data: { stderr_tail: tail },
    });
    throw new CompileError(
      `python -m py_compile failed (exit ${code}). Tail:\n${tail.slice(0, 600)}`,
    );
  }
  await appendEvent({
    jobId: options.jobId,
    kind: "log",
    step: options.step,
    message: `Python compile clean across ${pyFiles.length} file(s).`,
  });
}

/**
 * Helm lint + YAML parse on every .yaml/.yml file in the deployment repo.
 * Helm is best-effort: if `helm` is not on PATH, we log a warning and skip
 * the chart-level check (the YAML parse still runs).
 */
export async function compileDeployment(
  deploymentRoot: string,
  helmChartDir: string,
  options: CompileOptions,
): Promise<void> {
  // 1. YAML parse on every .yaml/.yml in the deployment tree using js-yaml
  //    (in-process; no Python pyyaml dep on the advisor host).
  const yamlFiles = await listFiles(deploymentRoot, (n) => n.endsWith(".yaml") || n.endsWith(".yml"));
  const yamlFailures: Array<{ path: string; error: string }> = [];
  for (const file of yamlFiles) {
    try {
      const text = await readFile(file, "utf8");
      // loadAll handles multi-document YAML (Helm templates often have ---).
      yaml.loadAll(text);
    } catch (e) {
      yamlFailures.push({
        path: relative(deploymentRoot, file),
        error: (e as Error).message,
      });
    }
  }
  if (yamlFailures.length > 0) {
    const tail = yamlFailures
      .map((f) => `${f.path}: ${f.error}`)
      .join("\n")
      .slice(-(options.maxErrorChars ?? 4_000));
    await appendEvent({
      jobId: options.jobId,
      kind: "log",
      step: options.step,
      message: `YAML parse failed in ${yamlFailures.length} file(s):\n${tail}`,
      data: { failures: yamlFailures },
    });
    throw new CompileError(`YAML parse failed in ${yamlFailures.length} file(s). Tail:\n${tail.slice(0, 600)}`);
  }
  await appendEvent({
    jobId: options.jobId,
    kind: "log",
    step: options.step,
    message: `YAML parse clean across ${yamlFiles.length} file(s).`,
  });

  // 2. Helm lint, if helm is available. If not, log + skip.
  const helmAvailable = await isOnPath(HELM_BIN);
  if (!helmAvailable) {
    await appendEvent({
      jobId: options.jobId,
      kind: "log",
      step: options.step,
      message: `helm not on PATH; skipping helm lint. Install helm to enable this check.`,
    });
    return;
  }
  const { code, stdout, stderr } = await runCapture(HELM_BIN, ["lint", helmChartDir]);
  if (code !== 0) {
    const tail = (stderr || stdout).slice(-(options.maxErrorChars ?? 4_000));
    await appendEvent({
      jobId: options.jobId,
      kind: "log",
      step: options.step,
      message: `helm lint failed:\n${tail}`,
      data: { stderr_tail: tail },
    });
    throw new CompileError(`helm lint failed (exit ${code}). Tail:\n${tail.slice(0, 600)}`);
  }
  await appendEvent({
    jobId: options.jobId,
    kind: "log",
    step: options.step,
    message: `helm lint clean for ${relative(deploymentRoot, helmChartDir)}.`,
  });
}

// ----- helpers --------------------------------------------------------------

async function listFiles(root: string, accept: (name: string) => boolean): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "__pycache__" || entry.name === ".git" || entry.name === "node_modules") continue;
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile() && accept(entry.name)) out.push(p);
    }
  }
  await walk(root);
  return out;
}

async function isOnPath(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("which", [bin], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

interface CaptureResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCapture(command: string, args: string[]): Promise<CaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

// Exposed to keep the file's only export unused-warning-free.
export { CompileError };

// Lightweight probe: does this look like a directory with at least one file?
export async function dirHasFiles(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    if (!s.isDirectory()) return false;
    const entries = await readdir(p);
    return entries.length > 0;
  } catch {
    return false;
  }
}
