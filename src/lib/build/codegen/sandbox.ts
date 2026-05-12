/**
 * Activity 11 — deploy_local_sandbox.
 *
 * Brings up the customised stack on the advisor host using docker-compose.
 * Auto-detects the available compose CLI (`docker compose` v2 plugin vs
 * `docker-compose` v1 binary) and honours `DOCKER_COMPOSE_CMD` if set.
 *
 * Idempotent: tears down any prior sandbox for this project before bringing
 * up the new one.
 */

import "server-only";
import { spawn } from "node:child_process";
import { appendEvent } from "../../services/buildJobs";

const HEALTHCHECK_TIMEOUT_MS = 120_000;
const HEALTHCHECK_POLL_MS = 5_000;
/**
 * Services that have no Docker HEALTHCHECK must stay continuously in
 * `running` state for this long before we trust them. Without this, Python
 * apps that import-error in their workers can briefly show "running" while
 * gunicorn's arbiter is still alive — only minutes later does it give up
 * and exit. Tests would otherwise hit a service that's about to die.
 */
const STABILIZATION_MS = 20_000;
/**
 * Services explicitly intended to run-once and exit (e.g. db-seed). These
 * should NOT be considered failures when their State is "exited" with a
 * zero exit code.
 */
const ONE_SHOT_SERVICES = new Set(["db-seed"]);

export interface DeployLocalSandboxArgs {
  deploymentRoot: string;
  jobId: string;
  step: string;
}

export interface SandboxResult {
  composeCli: string;
  servicesUp: string[];
}

export async function deployLocalSandbox(args: DeployLocalSandboxArgs): Promise<SandboxResult> {
  const composeCli = await detectComposeCli();
  await appendEvent({
    jobId: args.jobId,
    kind: "log",
    step: args.step,
    message: `Detected compose CLI: \`${composeCli}\``,
  });

  // Tear down any prior sandbox for this project. Idempotent — `down` on a
  // missing stack is a no-op.
  await runComposeStream(composeCli, ["-f", "docker-compose.sandbox.yaml", "down", "--remove-orphans"], args);

  // Bring up the new stack. Use the local images directly (Activity 9 built
  // them with the same tags the compose file references); no registry pull.
  await runComposeStream(composeCli, ["-f", "docker-compose.sandbox.yaml", "up", "-d"], args);

  // Poll for healthchecks.
  await waitForHealthy(composeCli, args);

  // Capture the running services for the report.
  const services = await captureCompose(composeCli, ["-f", "docker-compose.sandbox.yaml", "ps", "--services"], args);
  const servicesUp = services
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  await appendEvent({
    jobId: args.jobId,
    kind: "log",
    step: args.step,
    message: `Sandbox up. ${servicesUp.length} service(s) running: ${servicesUp.join(", ")}.`,
  });

  return { composeCli, servicesUp };
}

async function detectComposeCli(): Promise<string> {
  if (process.env.DOCKER_COMPOSE_CMD) return process.env.DOCKER_COMPOSE_CMD;
  // Try `docker compose` first (v2 plugin, standard on Linux).
  if (await canRun("docker", ["compose", "version"])) return "docker compose";
  // Fall back to `docker-compose` (v1 binary, common on macOS dev installs).
  if (await canRun("docker-compose", ["version"])) return "docker-compose";
  throw new Error(
    "Neither `docker compose` (v2 plugin) nor `docker-compose` (v1) is available on PATH. " +
      "Install Docker Desktop or set DOCKER_COMPOSE_CMD to your compose binary path.",
  );
}

async function canRun(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

async function waitForHealthy(composeCli: string, args: DeployLocalSandboxArgs): Promise<void> {
  const started = Date.now();
  // Track when each non-healthcheck service first entered `running`. We only
  // declare the sandbox healthy if every such service has been continuously
  // running for at least STABILIZATION_MS — this catches Python apps that
  // briefly run before crashing on import errors.
  const runningSince = new Map<string, number>();

  while (Date.now() - started < HEALTHCHECK_TIMEOUT_MS) {
    // Use `ps -a` so exited services appear too. Without `-a`, a crashed
    // container disappears from the listing entirely and we'd time out
    // instead of failing fast.
    const status = await captureCompose(
      composeCli,
      ["-f", "docker-compose.sandbox.yaml", "ps", "-a", "--format", "json"],
      args,
    );
    const lines = status.split("\n").map((l) => l.trim()).filter(Boolean);
    const services: Array<{ Service: string; State: string; Health: string; ExitCode: number }> = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        services.push({
          Service: parsed.Service ?? "",
          State: parsed.State ?? "",
          Health: parsed.Health ?? "",
          ExitCode: typeof parsed.ExitCode === "number" ? parsed.ExitCode : 0,
        });
      } catch {
        try {
          const arr = JSON.parse(line) as Array<Record<string, string | number>>;
          for (const s of arr)
            services.push({
              Service: String(s.Service ?? ""),
              State: String(s.State ?? ""),
              Health: String(s.Health ?? ""),
              ExitCode: typeof s.ExitCode === "number" ? s.ExitCode : 0,
            });
        } catch {}
      }
    }
    if (services.length === 0) {
      await sleep(HEALTHCHECK_POLL_MS);
      continue;
    }

    // Hard fail: any non-one-shot service in `exited` state means the
    // container crashed. Surface its logs and abort — there is no recovery.
    const crashed = services.filter(
      (s) => s.State === "exited" && !ONE_SHOT_SERVICES.has(s.Service),
    );
    if (crashed.length > 0) {
      for (const c of crashed) {
        await dumpServiceLogs(composeCli, c.Service, args);
      }
      throw new Error(
        `Sandbox bring-up failed — service(s) crashed: ${crashed.map((c) => `${c.Service} (exit ${c.ExitCode})`).join(", ")}. See logs above.`,
      );
    }

    const summary = services
      .map((s) => `${s.Service}=${s.State}${s.Health ? `/${s.Health}` : ""}`)
      .join(", ");
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `Sandbox health: ${summary}`,
    });

    // Update the running-since clock for each service.
    const now = Date.now();
    for (const s of services) {
      if (s.State === "running") {
        if (!runningSince.has(s.Service)) runningSince.set(s.Service, now);
      } else {
        runningSince.delete(s.Service);
      }
    }

    // Per-service ready check:
    //   - one-shot services (db-seed): exited with code 0 = ready
    //   - services with a healthcheck: Health === "healthy" = ready
    //   - services without a healthcheck: must be running for STABILIZATION_MS
    const ready = services.every((s) => {
      if (ONE_SHOT_SERVICES.has(s.Service)) {
        return s.State === "exited" && s.ExitCode === 0;
      }
      if (s.Health === "healthy") return true;
      if (s.Health === "starting" || s.Health === "unhealthy") return false;
      // No healthcheck — require stabilization.
      const runningStart = runningSince.get(s.Service);
      return s.State === "running" && runningStart !== undefined && now - runningStart >= STABILIZATION_MS;
    });
    if (ready) return;

    await sleep(HEALTHCHECK_POLL_MS);
  }
  throw new Error(
    `Sandbox healthcheck timed out after ${HEALTHCHECK_TIMEOUT_MS / 1000}s. Check service logs.`,
  );
}

/**
 * Dump the last 50 lines of a service's container logs into the build event
 * stream. Used when a service crashes during sandbox bring-up — surfaces the
 * import error / traceback / config issue to the implementer immediately.
 */
async function dumpServiceLogs(
  composeCli: string,
  service: string,
  args: DeployLocalSandboxArgs,
): Promise<void> {
  try {
    const out = await captureCompose(
      composeCli,
      ["-f", "docker-compose.sandbox.yaml", "logs", "--tail", "50", service],
      args,
    );
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `--- logs from crashed service "${service}" ---\n${out.trim()}`,
    });
  } catch (e) {
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `Failed to capture logs for ${service}: ${(e as Error).message}`,
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runComposeStream(
  composeCli: string,
  composeArgs: string[],
  args: DeployLocalSandboxArgs,
): Promise<void> {
  const [cmd, ...prefix] = composeCli.split(" ");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, [...prefix, ...composeArgs], {
      cwd: args.deploymentRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const sink = (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim()) {
          appendEvent({ jobId: args.jobId, kind: "log", step: args.step, message: line }).catch(() => undefined);
        }
      }
    };
    child.stdout?.on("data", sink);
    child.stderr?.on("data", sink);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${composeCli} ${composeArgs[1] ?? composeArgs[0]} exited with code ${code}`));
    });
  });
}

async function captureCompose(
  composeCli: string,
  composeArgs: string[],
  args: DeployLocalSandboxArgs,
): Promise<string> {
  const [cmd, ...prefix] = composeCli.split(" ");
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...prefix, ...composeArgs], {
      cwd: args.deploymentRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr?.on("data", (b: Buffer) => (stderr += b.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${composeCli} exited with ${code}: ${stderr.trim()}`));
    });
  });
}
