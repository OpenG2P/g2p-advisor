/**
 * Phase 2 build orchestrator — playbook-driven, abort-on-error.
 *
 * The Activity sequence is NOT hardcoded here. It comes from the playbook's
 * Phase 2 `### Activities` section in
 * use-case-implementation.md. The orchestrator parses the playbook, reads
 * the ordered Activity name list, and dispatches each name to a registered
 * handler in HANDLERS below. Reordering or renaming Activities in the
 * playbook reorders / renames them in the build with no code change.
 *
 * Adding a new Activity:
 *   1. Add it to the playbook's `### Activities` section under the right
 *      `#### N. <activity_name>` heading.
 *   2. Register a handler in HANDLERS keyed on the same name.
 *   3. Mirror the playbook to g2p-wiki.
 *
 * Removing or reordering Activities is just a playbook edit.
 *
 * Failure semantics: abort-on-error per the playbook's "Execution model"
 * section. A handler that throws stops the phase; no later Activities run.
 * The job row flips to `failed`, a summary event fires, and the implementer
 * sees the error in the Build Activity Panel.
 */

import "server-only";
import { spawn } from "node:child_process";

import { getProject } from "../services/projects";
import {
  appendEvent,
  createBuildJob,
  getBuildJob,
  markFailed,
  markSucceeded,
  setCurrentStep,
  type BuildEventKind,
  type BuildJob,
} from "../services/buildJobs";
import { getGitLabClient } from "../gitlab/client";
import { ensureProjectWorkspace, resetDirectory, type ProjectWorkspace } from "./workspace";
import { BuildInputsMissingError, validateBuildInputs, type ValidatedBuildInputs } from "./inputs";
import { generateExtensionFiles, pushExtensionRepo } from "./codegen/extension";
import { generateDeploymentFiles, pushDeploymentRepo } from "./codegen/deployment";
import { compileDeployment, compileExtension } from "./codegen/compile";
import { reviewExtensionCode } from "./codegen/review";
import { generateTestSuite as generateTestSuiteImpl } from "./codegen/tests";
import { deployLocalSandbox as deployLocalSandboxImpl } from "./codegen/sandbox";
import { runSmokeTests as runSmokeTestsImpl } from "./codegen/smoke";
import { buildImagesLocally, pushImagesToRegistry } from "./codegen/dockerBuild";
import { buildRegisterSpecs, imageName } from "./codegen/extensionTemplates";
import { getWikiClient } from "../wiki/client";
import { parsePlaybook } from "../wiki/playbook";
import { join } from "node:path";

/**
 * Pinned reference SHA for Farmer Registry. Bump deliberately — the audit
 * doc (docs/farmer-registry-audit.md) is taken at this SHA. Do not point at
 * `develop` here; codegen substitutions lock against a known shape.
 */
const REFERENCE_REPO = "https://github.com/OpenG2P/farmer-registry.git";
const REFERENCE_BRANCH = process.env.FARMER_REGISTRY_REF ?? "develop";

const EXPECTED_SERVICES = [
  "staff-portal-api",
  "partner-api",
  "celery",
  "staff-portal-ui",
  "db-seed",
] as const;

function expectedImagesFor(orgMnemonic: string, registryMnemonic: string): { name: string }[] {
  return EXPECTED_SERVICES.map((svc) => ({
    name: imageName(orgMnemonic, registryMnemonic, svc),
  }));
}

interface StepContext {
  job: BuildJob;
  inputs: ValidatedBuildInputs;
  workspace: ProjectWorkspace;
  /** Filled in once prepare_gitlab_workspace runs. */
  gitlab?: {
    extensionProjectId: number;
    extensionHttpUrl: string;
    extensionWebUrl: string;
    deploymentProjectId: number;
    deploymentHttpUrl: string;
    deploymentWebUrl: string;
  };
  /** Filled in once generate_extension_repo runs. */
  extensionPackageDir?: string;
  /** Filled in once generate_deployment_repo runs. */
  deploymentHelmChartDir?: string;
  artifacts: Record<string, unknown>;
}

class StepFailure extends Error {
  constructor(public readonly step: string, message: string) {
    super(message);
    this.name = "StepFailure";
  }
}

async function logEvent(
  job: BuildJob,
  step: string,
  kind: BuildEventKind,
  message: string,
  data?: Record<string, unknown>,
): Promise<void> {
  await appendEvent({ jobId: job.id, kind, step, message, data });
}

class AbortedByUserError extends Error {
  constructor() {
    super("Build aborted by user.");
    this.name = "AbortedByUserError";
  }
}

async function runStep(
  ctx: StepContext,
  step: string,
  body: () => Promise<void>,
): Promise<void> {
  // Cooperative cancellation. POST /build/abort flips the row to 'aborted';
  // we notice between steps and bail out. A step already in flight finishes
  // naturally — e.g. a long git clone or LLM call won't be killed mid-stream
  // by this check, but the next step won't start.
  const fresh = await getBuildJob(ctx.job.id);
  if (fresh && fresh.status !== "running") {
    throw new AbortedByUserError();
  }

  // setCurrentStep is best-effort — if the DB hiccups here we still want the
  // step to run. The current_step column is for display only; the event log
  // is the source of truth for step ordering.
  try {
    await setCurrentStep(ctx.job.id, step);
  } catch (e) {
    console.error(`[build] setCurrentStep(${step}) failed for job ${ctx.job.id}:`, e);
  }
  await logEvent(ctx.job, step, "step_start", `→ ${step}`);
  try {
    await body();
    await logEvent(ctx.job, step, "step_done", `✓ ${step}`);
  } catch (e) {
    const message = (e as Error).message;
    // Use the safe variant so a doomed appendEvent doesn't mask the original
    // step failure with an unrelated db error in the outer catch.
    try {
      await logEvent(ctx.job, step, "step_fail", `✗ ${step}: ${message}`, {
        error: message,
      });
    } catch (logErr) {
      console.error(`[build] failed to emit step_fail for job ${ctx.job.id}/${step}:`, logErr);
    }
    throw new StepFailure(step, message);
  }
}

// ----- entry point ---------------------------------------------------------

export interface RunBuildJobOptions {
  projectId: string;
  userId: string;
}

export async function runBuildJob(options: RunBuildJobOptions): Promise<BuildJob> {
  const project = await getProject(options.userId, options.projectId);
  if (!project) throw new Error(`Project ${options.projectId} not found for user ${options.userId}`);
  if (project.current_phase < 2) {
    throw new Error(
      `Project ${project.id} is on phase ${project.current_phase} — Phase 1 must be approved before Phase 2 can start.`,
    );
  }

  // Validation runs both here and in the API route. Doing it again is cheap
  // and means runBuildJob is safe to call from anywhere (cron, scripts, …)
  // not just the route.
  const inputs = validateBuildInputs(project);

  // Job row + workspace are inside the outer try/catch so that ANY failure
  // — even before the first runStep — flips the row to 'failed' and emits
  // a summary event. Otherwise the row sits in 'running' forever and the UI
  // hangs on "Waiting for events…".
  const job = await createBuildJob(project.id, 2);
  const ctx: StepContext = {
    job,
    inputs,
    // workspace is filled in below; declared early so the catch can refer to it.
    workspace: undefined as unknown as ProjectWorkspace,
    artifacts: {},
  };

  try {
    ctx.workspace = await ensureProjectWorkspace(project.id, project.name, job.id);

    // Read the Activity sequence from the playbook — the playbook is the
    // contract. If we can't read or parse it, abort with a clear error
    // rather than silently falling back to a hardcoded list.
    const activities = await loadPhase2Activities();
    for (const name of activities) {
      const handler = HANDLERS[name];
      if (!handler) {
        throw new Error(
          `Playbook references Activity "${name}" but the orchestrator has no handler registered for it. ` +
            `Register one in src/lib/build/orchestrator.ts → HANDLERS, or remove the Activity from the playbook.`,
        );
      }
      await runStep(ctx, name, () => handler(ctx));
    }

    await markSucceeded(job.id, ctx.artifacts);
    await safeAppendEvent({
      jobId: job.id,
      kind: "summary",
      message: "Build job succeeded.",
      data: ctx.artifacts,
    });
    return { ...job, status: "succeeded", artifacts: ctx.artifacts };
  } catch (e) {
    // User abort: the abort route already flipped the row to 'aborted' and
    // wrote a summary event. Nothing more for us to do beyond logging.
    if (e instanceof AbortedByUserError) {
      console.log(`[build] job ${job.id} aborted by user.`);
      return { ...job, status: "aborted", error_message: "Aborted by user", artifacts: ctx.artifacts };
    }

    const failingStep = e instanceof StepFailure ? e.step : "orchestrator";
    const message = (e as Error).message;
    const stack = (e as Error).stack ?? "";
    console.error(`[build] job ${job.id} failed at ${failingStep}: ${message}\n${stack}`);
    // Mark failed first — guaranteed to update the DB row even if event
    // emission fails. Then try to emit a summary; swallow any event-emit
    // failures so the catch itself never throws.
    try {
      await markFailed(job.id, `${failingStep}: ${message}`);
    } catch (markErr) {
      console.error(`[build] failed to mark job ${job.id} failed:`, markErr);
    }
    await safeAppendEvent({
      jobId: job.id,
      kind: "summary",
      step: failingStep,
      message: `Build job failed at ${failingStep}: ${message}`,
      data: { failing_step: failingStep, error: message, artifacts: ctx.artifacts },
    });
    return { ...job, status: "failed", error_message: message, artifacts: ctx.artifacts };
  }
}

/**
 * Wrapper around appendEvent that NEVER throws. The orchestrator's failure
 * path must always succeed at marking the job; an event-emit failure must
 * not prevent the summary from being recorded.
 */
async function safeAppendEvent(args: {
  jobId: string;
  kind: BuildEventKind;
  step?: string;
  message: string;
  data?: Record<string, unknown>;
}): Promise<void> {
  try {
    await appendEvent(args);
  } catch (e) {
    console.error(
      `[build] failed to append ${args.kind} event for job ${args.jobId} (step=${args.step ?? "<none>"}):`,
      e,
    );
  }
}

// ----- step bodies ---------------------------------------------------------

async function collectBuildInputs(ctx: StepContext): Promise<void> {
  // Validation already ran before the job was created. This step just records
  // the input summary in the event log so the Build Activity Panel can show
  // exactly what the build is about to consume.
  await logEvent(ctx.job, "collect_build_inputs", "log", "Phase 2 inputs validated.", {
    registry_mnemonic: ctx.inputs.registry_mnemonic,
    register_count: Object.keys(ctx.inputs.register_mnemonics).length,
    gitlab_user_handle: ctx.inputs.gitlab_user_handle,
    production_domains: ctx.inputs.production_domain_name,
  });
}

async function prepareGitLabWorkspace(ctx: StepContext): Promise<void> {
  const gitlab = getGitLabClient();
  const subgroup = await gitlab.ensureUserSubgroup(ctx.inputs.gitlab_user_handle);
  await logEvent(ctx.job, "prepare_gitlab_workspace", "log", `Subgroup ready: ${subgroup.full_path}`, {
    subgroup_path: subgroup.full_path,
    subgroup_url: subgroup.web_url,
  });

  const extensionName = `${ctx.inputs.registry_mnemonic}-extension`;
  const deploymentName = `${ctx.inputs.registry_mnemonic}-deployment`;

  const ext = await gitlab.ensureProject(subgroup.id, extensionName);
  const dep = await gitlab.ensureProject(subgroup.id, deploymentName);

  // GitLab auto-protects `develop` on new projects; the orchestrator force-
  // pushes the regenerated tree on every build, which requires unprotected.
  // Idempotent — no-op if already unprotected.
  await gitlab.unprotectBranch(ext.id, "develop");
  await gitlab.unprotectBranch(dep.id, "develop");

  // Allowlist the deployment project's CI_JOB_TOKEN on the extension
  // project. Without this, the deployment repo's .gitlab-ci.yml fails to
  // clone the sibling extension repo with a 403 from GitLab even though
  // both repos belong to the same group.
  await gitlab.allowJobTokenAccess(ext.id, dep.id);

  await gitlab.inviteDeveloperByEmail(ext.id, ctx.inputs.gitlab_user_email);
  await gitlab.inviteDeveloperByEmail(dep.id, ctx.inputs.gitlab_user_email);

  ctx.gitlab = {
    extensionProjectId: ext.id,
    extensionHttpUrl: ext.http_url_to_repo,
    extensionWebUrl: ext.web_url,
    deploymentProjectId: dep.id,
    deploymentHttpUrl: dep.http_url_to_repo,
    deploymentWebUrl: dep.web_url,
  };
  ctx.artifacts.gitlab = {
    extension_url: ext.web_url,
    deployment_url: dep.web_url,
    subgroup_url: subgroup.web_url,
  };

  await logEvent(
    ctx.job,
    "prepare_gitlab_workspace",
    "log",
    `Projects ready: ${ext.path_with_namespace}, ${dep.path_with_namespace}`,
    {
      extension_url: ext.web_url,
      deployment_url: dep.web_url,
      developer_invited: ctx.inputs.gitlab_user_email,
    },
  );
}

async function cloneReferenceRegistry(ctx: StepContext): Promise<void> {
  await resetDirectory(ctx.workspace.reference);
  await runProcess(
    "git",
    ["clone", "--depth", "1", "--branch", REFERENCE_BRANCH, REFERENCE_REPO, ctx.workspace.reference],
    ctx.job.id,
    "clone_reference_registry",
  );
  // Resolve and record the actual SHA so the Build Report ties the artefacts
  // to a precise reference revision.
  const sha = (
    await captureProcess(
      "git",
      ["-C", ctx.workspace.reference, "rev-parse", "HEAD"],
      ctx.job.id,
      "clone_reference_registry",
    )
  ).trim();
  ctx.artifacts.reference = { repo: REFERENCE_REPO, branch: REFERENCE_BRANCH, sha };
  await logEvent(ctx.job, "clone_reference_registry", "log", `Reference cloned at ${sha}`);
}

async function stepGenerateExtensionRepo(ctx: StepContext): Promise<void> {
  if (!ctx.gitlab) throw new Error("GitLab workspace not prepared.");
  const result = await generateExtensionFiles({
    inputs: ctx.inputs,
    workspace: ctx.workspace,
    jobId: ctx.job.id,
    step: "generate_extension_repo",
  });
  ctx.extensionPackageDir = result.packageDir;
  ctx.artifacts.extension = {
    url: ctx.gitlab.extensionWebUrl,
    files_generated: result.filesGenerated,
    package_dir: result.packageDir,
  };
}

async function stepReviewExtensionCode(ctx: StepContext): Promise<void> {
  if (!ctx.extensionPackageDir) throw new Error("Extension package dir not set.");
  const registers = buildRegisterSpecs(ctx.inputs);
  await reviewExtensionCode({
    packageRoot: join(ctx.workspace.extension, "src", ctx.extensionPackageDir),
    registers,
    registryMnemonic: ctx.inputs.registry_mnemonic,
    registryMnemonicUnderscored: ctx.inputs.registry_mnemonic_underscored,
    jobId: ctx.job.id,
    step: "review_extension_code",
  });
}

async function stepCompileExtension(ctx: StepContext): Promise<void> {
  if (!ctx.extensionPackageDir) throw new Error("Extension package dir not set.");
  await compileExtension(
    join(ctx.workspace.extension, "src", ctx.extensionPackageDir),
    { jobId: ctx.job.id, step: "compile_extension" },
  );
}

async function stepPushExtensionRepo(ctx: StepContext): Promise<void> {
  if (!ctx.gitlab) throw new Error("GitLab workspace not prepared.");
  const registers = buildRegisterSpecs(ctx.inputs).map((r) => ({ mnemonic: r.mnemonic }));
  const { sha } = await pushExtensionRepo({
    workspace: ctx.workspace,
    inputs: ctx.inputs,
    jobId: ctx.job.id,
    step: "push_extension_repo",
    pushHttpUrl: ctx.gitlab.extensionHttpUrl,
    registers,
  });
  (ctx.artifacts.extension as Record<string, unknown>).sha = sha;
}

async function stepGenerateDeploymentRepo(ctx: StepContext): Promise<void> {
  if (!ctx.gitlab) throw new Error("GitLab workspace not prepared.");
  const gitlab = getGitLabClient();
  const imageBasePath = `${gitlab.config.registryHost}/${gitlab.config.parentGroup}/${ctx.inputs.gitlab_user_handle.toLowerCase()}/${ctx.inputs.registry_mnemonic}-deployment`;
  const result = await generateDeploymentFiles({
    inputs: ctx.inputs,
    workspace: ctx.workspace,
    jobId: ctx.job.id,
    step: "generate_deployment_repo",
    imageBasePath,
  });
  ctx.deploymentHelmChartDir = result.helmChartDir;
  ctx.artifacts.deployment = {
    url: ctx.gitlab.deploymentWebUrl,
    image_base: result.imageBasePath,
    helm_chart_dir: result.helmChartDir,
  };
}

async function stepCompileDeployment(ctx: StepContext): Promise<void> {
  if (!ctx.deploymentHelmChartDir) throw new Error("Deployment helm chart dir not set.");
  await compileDeployment(
    ctx.workspace.deployment,
    join(ctx.workspace.deployment, ctx.deploymentHelmChartDir),
    { jobId: ctx.job.id, step: "compile_deployment" },
  );
}

async function stepBuildImagesLocally(ctx: StepContext): Promise<void> {
  if (!ctx.gitlab) throw new Error("GitLab workspace not prepared.");
  const gitlab = getGitLabClient();
  const imageBasePath = (ctx.artifacts.deployment as Record<string, unknown>).image_base as string;
  const result = await buildImagesLocally({
    deploymentRoot: ctx.workspace.deployment,
    extensionRoot: ctx.workspace.extension,
    organisationMnemonic: ctx.inputs.organisation_mnemonic,
    registryMnemonic: ctx.inputs.registry_mnemonic,
    imageBasePath,
    tag: "develop",
    gitlabToken: gitlab.config.token,
    registryHost: gitlab.config.registryHost,
    jobId: ctx.job.id,
    step: "build_images_locally",
  });
  ctx.artifacts.images = result.tagged.map((ref) => ({ ref }));
}

async function stepPushImagesToRegistry(ctx: StepContext): Promise<void> {
  if (!ctx.gitlab) throw new Error("GitLab workspace not prepared.");
  const gitlab = getGitLabClient();
  const imageBasePath = (ctx.artifacts.deployment as Record<string, unknown>).image_base as string;
  await pushImagesToRegistry({
    deploymentRoot: ctx.workspace.deployment,
    extensionRoot: ctx.workspace.extension,
    organisationMnemonic: ctx.inputs.organisation_mnemonic,
    registryMnemonic: ctx.inputs.registry_mnemonic,
    imageBasePath,
    tag: "develop",
    gitlabToken: gitlab.config.token,
    registryHost: gitlab.config.registryHost,
    jobId: ctx.job.id,
    step: "push_images_to_registry",
  });
  // Sanity check via API — registry should now carry every prefixed image.
  const expected = expectedImagesFor(ctx.inputs.organisation_mnemonic, ctx.inputs.registry_mnemonic);
  const missing = await gitlab.findMissingImages(ctx.gitlab.deploymentProjectId, expected);
  if (missing.length > 0) {
    throw new Error(
      `Push appeared to succeed, but Container Registry doesn't show: ${missing.join(", ")}.`,
    );
  }
}

async function stepPushDeploymentRepo(ctx: StepContext): Promise<void> {
  if (!ctx.gitlab) throw new Error("GitLab workspace not prepared.");
  const imageBasePath = (ctx.artifacts.deployment as Record<string, unknown>).image_base as string;
  const { sha } = await pushDeploymentRepo({
    workspace: ctx.workspace,
    inputs: ctx.inputs,
    jobId: ctx.job.id,
    step: "push_deployment_repo",
    pushHttpUrl: ctx.gitlab.deploymentHttpUrl,
    imageBasePath,
  });
  (ctx.artifacts.deployment as Record<string, unknown>).sha = sha;
}

async function generateTestSuite(ctx: StepContext): Promise<void> {
  const registers = buildRegisterSpecs(ctx.inputs);
  const result = await generateTestSuiteImpl({
    deploymentRoot: ctx.workspace.deployment,
    registers,
    registryMnemonic: ctx.inputs.registry_mnemonic,
    functionalIdPattern: ctx.inputs.functional_id_encoding_pattern,
    jobId: ctx.job.id,
    step: "generate_test_suite",
  });
  ctx.artifacts.tests = {
    files_generated: result.filesGenerated,
    per_register_count: result.perRegisterCount,
  };
}

async function deployLocalSandbox(ctx: StepContext): Promise<void> {
  const result = await deployLocalSandboxImpl({
    deploymentRoot: ctx.workspace.deployment,
    jobId: ctx.job.id,
    step: "deploy_local_sandbox",
  });
  ctx.artifacts.sandbox = {
    compose_cli: result.composeCli,
    services_up: result.servicesUp,
  };
}

async function runSmokeTests(ctx: StepContext): Promise<void> {
  const result = await runSmokeTestsImpl({
    deploymentRoot: ctx.workspace.deployment,
    venvDir: join(ctx.workspace.root, ".test-venv"),
    jobId: ctx.job.id,
    step: "run_smoke_tests",
  });
  ctx.artifacts.smoke = result as unknown as Record<string, unknown>;
}

async function produceBuildReport(ctx: StepContext): Promise<void> {
  // Emit a structured artefact summary; the human-readable Build Report is
  // generated by a separate LLM pass (see prompts/buildReport.ts — to be
  // added) that consumes this payload plus the event log.
  ctx.artifacts.summary = {
    registry_mnemonic: ctx.inputs.registry_mnemonic,
    gitlab: ctx.artifacts.gitlab,
    images: ctx.artifacts.images,
    workspace_root: ctx.workspace.root,
    completed_at: new Date().toISOString(),
  };
  await logEvent(ctx.job, "produce_build_report", "log", "Build artefact summary recorded.", ctx.artifacts.summary as Record<string, unknown>);
}

// ----- handler registry + playbook loader ----------------------------------

/**
 * Maps each Activity name (as it appears in the playbook's
 * `### Activities` section) to its TypeScript handler. The orchestrator's
 * main loop iterates the playbook's ordered name list and dispatches each
 * to the matching entry here.
 *
 * The playbook is the source of truth for ORDER and PRESENCE; this map is
 * the source of truth for IMPLEMENTATION. Adding a new Activity =
 * (a) playbook edit, (b) register handler here.
 */
const HANDLERS: Record<string, (ctx: StepContext) => Promise<void>> = {
  collect_build_inputs: collectBuildInputs,
  prepare_gitlab_workspace: prepareGitLabWorkspace,
  clone_reference_registry: cloneReferenceRegistry,
  generate_extension_files: stepGenerateExtensionRepo,
  review_extension_code: stepReviewExtensionCode,
  compile_extension: stepCompileExtension,
  generate_deployment_files: stepGenerateDeploymentRepo,
  compile_deployment: stepCompileDeployment,
  build_images_locally: stepBuildImagesLocally,
  generate_test_suite: generateTestSuite,
  deploy_local_sandbox: deployLocalSandbox,
  run_smoke_tests: runSmokeTests,
  push_extension_repo: stepPushExtensionRepo,
  push_deployment_repo: stepPushDeploymentRepo,
  push_images_to_registry: stepPushImagesToRegistry,
  produce_build_report: produceBuildReport,
};

async function loadPhase2Activities(): Promise<string[]> {
  const wiki = getWikiClient();
  const playbookPage = await wiki.getPlaybook("registry");
  if (!playbookPage) {
    throw new Error(
      "Playbook page not found in wiki. Run `npm run mirror:playbooks` in g2p-wiki/tools.",
    );
  }
  const phases = parsePlaybook(playbookPage.body);
  const phase2 = phases.find((p) => p.phase === 2);
  const list = phase2?.activities ?? [];
  if (list.length === 0) {
    throw new Error(
      "Playbook's Phase 2 has no Activities defined (or the parser couldn't find them). " +
        "Check the `### Activities` section uses `#### N. <activity_name>` headings.",
    );
  }
  return list;
}

// ----- subprocess helpers --------------------------------------------------

async function runProcess(
  command: string,
  args: string[],
  jobId: string,
  step: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stream = (line: string) =>
      appendEvent({ jobId, kind: "log", step, message: line }).catch(() => undefined);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      let nl: number;
      while ((nl = stdout.indexOf("\n")) >= 0) {
        const line = stdout.slice(0, nl);
        stdout = stdout.slice(nl + 1);
        if (line.trim()) stream(line);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      let nl: number;
      while ((nl = stderr.indexOf("\n")) >= 0) {
        const line = stderr.slice(0, nl);
        stderr = stderr.slice(nl + 1);
        if (line.trim()) stream(line);
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (stdout.trim()) stream(stdout);
      if (stderr.trim()) stream(stderr);
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code}`));
    });
  });
}

async function captureProcess(
  command: string,
  args: string[],
  jobId: string,
  step: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else {
        appendEvent({ jobId, kind: "log", step, message: stderr.trim() }).catch(() => undefined);
        reject(new Error(`${command} exited with code ${code}: ${stderr.trim()}`));
      }
    });
  });
}
