/**
 * Local Docker image build + push to GitLab Container Registry.
 *
 * Replaces GitLab CI as the image producer in v0.2. CI is dropped because
 *   (a) building on GitLab.com SaaS shared runners burns 5–10 min per build
 *       even with caching;
 *   (b) we want fast iteration — local errors surface immediately, no
 *       CI-poll round-trip;
 *   (c) the local sandbox bring-up (step 8) re-uses the same images the
 *       advisor host just built.
 *
 * Pre-requisites on the advisor host:
 *   - `docker` daemon installed and running
 *   - the advisor's GITLAB_TOKEN works as a registry password — the docker
 *     login is performed automatically here, scoped to this build
 *
 * The deployment repo's `docker/scripts/build.sh` + `parse_service.py` are
 * reused verbatim from the upstream Farmer Registry layout. The orchestrator
 * just stages the workspace correctly (extension copied alongside docker/)
 * and invokes the upstream build script per service.
 */

import "server-only";
import { spawn } from "node:child_process";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { appendEvent } from "../../services/buildJobs";
import { imageName } from "./extensionTemplates";

class DockerBuildError extends Error {}

export interface DockerBuildArgs {
  /** Workspace deployment dir (contains docker/, helm/, etc). */
  deploymentRoot: string;
  /** Workspace extension dir (contains pyproject.toml + src/). */
  extensionRoot: string;
  /** Implementing organisation's short ID (e.g. "doh"). */
  organisationMnemonic: string;
  /** Mnemonic e.g. "health-worker". */
  registryMnemonic: string;
  /** Container Registry path: registry.gitlab.com/<group>/<project>. */
  imageBasePath: string;
  /** Tag (default "develop"). */
  tag?: string;
  /** GitLab token used both for `git clone` (already happened) and `docker login`. */
  gitlabToken: string;
  /** Hostname of the registry, e.g. "registry.gitlab.com". */
  registryHost: string;
  jobId: string;
  step: string;
}

// Services driven by docker/scripts/build.sh — it parses develop.txt, sets
// --build-arg REPO_URL and GIT_BRANCH for git-cloned services (staff-portal-ui),
// stages local_deps for path-based services (the three Python backends), and
// runs `docker build` with the right tag.
const BUILD_SCRIPT_SERVICES = [
  "staff-portal-api",
  "partner-api",
  "celery",
  "staff-portal-ui",
] as const;
// db-seed has no develop.txt — it's a Postgres image that bakes the
// extension's SQL configurations + sample-data into entrypoint.sh's seed loop.
// We invoke `docker build` directly with EXTENSION_DIR pointing at the
// staged extension copy.
const ALL_SERVICES = [...BUILD_SCRIPT_SERVICES, "db-seed"] as const;

/**
 * Build all five service images locally. Does NOT push to any registry —
 * the playbook's build-locally-first policy means pushing is a separate
 * later Activity (`push_images_to_registry`) that only runs once every
 * verification step has passed.
 *
 * Returns the list of locally-tagged image references the next push step
 * will operate on.
 */
export async function buildImagesLocally(args: DockerBuildArgs): Promise<{ tagged: string[] }> {
  const tag = args.tag ?? "develop";

  // 1. Stage the extension repo as a sibling of docker/ inside the deployment
  //    workspace so docker/scripts/build.sh's `./<mnemonic>-extension`
  //    local-path reference resolves.
  const stagedExtensionDir = join(args.deploymentRoot, `${args.registryMnemonic}-extension`);
  await rm(stagedExtensionDir, { recursive: true, force: true });
  await copyDirectory(args.extensionRoot, stagedExtensionDir);
  await appendEvent({
    jobId: args.jobId,
    kind: "log",
    step: args.step,
    message: `Staged extension at ${stagedExtensionDir} for local Docker build.`,
  });

  // 2. Build each service. Sequential — single docker daemon, readable logs.
  const tagged: string[] = [];
  for (const service of ALL_SERVICES) {
    const imageRef = `${args.imageBasePath}/${imageName(args.organisationMnemonic, args.registryMnemonic, service)}:${tag}`;

    if (BUILD_SCRIPT_SERVICES.includes(service as (typeof BUILD_SCRIPT_SERVICES)[number])) {
      // build.sh resolves SERVICE_FILE relative to its own docker/ directory.
      await runStream(
        "bash",
        [join("docker", "scripts", "build.sh"), `${service}/develop.txt`],
        args.deploymentRoot,
        args.jobId,
        args.step,
      );
    } else if (service === "db-seed") {
      // The upstream db-seed Dockerfile expects build context = deployment
      // repo root so that BOTH `<extension-folder>/src/` AND
      // `docker/db-seed/entrypoint.sh` resolve. The build-arg the Dockerfile
      // reads is EXTENSION_FOLDER (the path to the extension repo, relative
      // to the build context), not EXTENSION_DIR.
      await runStream(
        "docker",
        [
          "build",
          "-t",
          imageRef,
          "--build-arg",
          `EXTENSION_FOLDER=${args.registryMnemonic}-extension`,
          "-f",
          "docker/db-seed/Dockerfile",
          ".",
        ],
        args.deploymentRoot,
        args.jobId,
        args.step,
      );
    }
    tagged.push(imageRef);
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `Built locally: ${imageRef}`,
    });
  }
  return { tagged };
}

/**
 * Push every locally-tagged image to the GitLab Container Registry. Runs
 * after build_images_locally + sandbox + smoke tests have all succeeded;
 * by the time this runs we already know the images work end-to-end.
 */
export async function pushImagesToRegistry(args: DockerBuildArgs): Promise<{ pushed: string[] }> {
  const tag = args.tag ?? "develop";

  // docker login (mask token in logs).
  await runStream(
    "docker",
    ["login", args.registryHost, "-u", "oauth2", "--password-stdin"],
    args.deploymentRoot,
    args.jobId,
    args.step,
    args.gitlabToken + "\n",
    [args.gitlabToken],
  );
  await appendEvent({
    jobId: args.jobId,
    kind: "log",
    step: args.step,
    message: `Docker logged in to ${args.registryHost}.`,
  });

  const pushed: string[] = [];
  for (const service of ALL_SERVICES) {
    const imageRef = `${args.imageBasePath}/${imageName(args.organisationMnemonic, args.registryMnemonic, service)}:${tag}`;
    await runStream("docker", ["push", imageRef], args.deploymentRoot, args.jobId, args.step);
    pushed.push(imageRef);
    await appendEvent({
      jobId: args.jobId,
      kind: "log",
      step: args.step,
      message: `Pushed ${imageRef}`,
    });
  }
  return { pushed };
}

// ----- helpers --------------------------------------------------------------

async function copyDirectory(src: string, dest: string): Promise<void> {
  const s = await stat(src);
  if (!s.isDirectory()) throw new DockerBuildError(`copyDirectory: source ${src} is not a directory.`);
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const sp = join(src, entry.name);
    const dp = join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirectory(sp, dp);
    } else if (entry.isFile()) {
      await mkdir(dirname(dp), { recursive: true });
      await copyFile(sp, dp);
    }
  }
}

/**
 * Spawn a process and stream its stdout+stderr line-by-line into the build
 * event log. Throws on non-zero exit.
 */
async function runStream(
  command: string,
  args: string[],
  cwd: string,
  jobId: string,
  step: string,
  stdinInput?: string,
  mask: string[] = [],
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: [stdinInput ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (stdinInput) {
      child.stdin?.write(stdinInput);
      child.stdin?.end();
    }
    const sink = (chunk: Buffer) => {
      let text = chunk.toString();
      for (const m of mask) {
        if (m) text = text.split(m).join("***");
      }
      for (const line of text.split("\n")) {
        if (line.trim()) {
          appendEvent({ jobId, kind: "log", step, message: line }).catch(() => undefined);
        }
      }
    };
    child.stdout?.on("data", sink);
    child.stderr?.on("data", sink);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new DockerBuildError(
            `${command} ${args[0] ?? ""} exited with code ${code} in ${cwd}`,
          ),
        );
    });
  });
}
