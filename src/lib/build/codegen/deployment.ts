/**
 * Step 5 — generate_deployment_repo.
 *
 * Pipeline:
 *   1. Wipe the workspace's `deployment/` dir.
 *   2. Copy the cloned reference's `docker/` and `helm/openg2p-farmer-registry/`
 *      trees over, renaming the Helm chart directory to the customised one.
 *   3. Apply text substitutions (farmer → mnemonic, image refs).
 *   4. Rewrite each `develop.txt`'s first line to point at the project's
 *      Container Registry, and replace the local `./farmer-extension`
 *      reference with `./<mnemonic>-extension` (the sibling repo cloned by
 *      `.gitlab-ci.yml` at CI time).
 *   5. Regenerate Chart.yaml + values.yaml from inputs.
 *   6. Write `.gitlab-ci.yml` and `docker-compose.sandbox.yaml`.
 *   7. Init git, commit, force-push to the GitLab deployment project.
 */

import "server-only";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { copyTree, substituteInTree, pathExists } from "./substitute";
import {
  fullImageRef,
  renderDisabledCiYaml,
  renderDockerComposeSandboxYaml,
  renderHelmChartYaml,
  renderHelmValuesYaml,
  type ImageRefs,
} from "./deploymentTemplates";
import { helmChartName, imageName, toDisplayName } from "./extensionTemplates";
import { initCommitAndPush } from "./git";
import { getGitLabClient } from "../../gitlab/client";
import { appendEvent } from "../../services/buildJobs";
import type { ValidatedBuildInputs } from "../inputs";
import type { ProjectWorkspace } from "../workspace";

export interface GenerateDeploymentFilesArgs {
  inputs: ValidatedBuildInputs;
  workspace: ProjectWorkspace;
  jobId: string;
  step: string;
  /** Container-registry path the deployment images publish under. */
  imageBasePath: string;
}

export interface GeneratedDeploymentResult {
  helmChartDir: string;
  imageBasePath: string;
}

export interface PushDeploymentRepoArgs {
  workspace: ProjectWorkspace;
  inputs: ValidatedBuildInputs;
  jobId: string;
  step: string;
  pushHttpUrl: string;
  imageBasePath: string;
}

const SERVICE_DIRS = ["staff-portal-api", "partner-api", "celery", "staff-portal-ui"] as const;

/**
 * Generate the deployment repo's files into the workspace. Does NOT push;
 * caller runs compile + local Docker build between this and pushDeploymentRepo.
 */
export async function generateDeploymentFiles(
  args: GenerateDeploymentFilesArgs,
): Promise<GeneratedDeploymentResult> {
  const { inputs, workspace, jobId, step } = args;
  const referenceDocker = join(workspace.reference, "docker");
  const referenceHelm = join(workspace.reference, "helm/openg2p-farmer-registry");
  const target = workspace.deployment;
  const refs: ImageRefs = {
    basePath: args.imageBasePath,
    tag: "develop",
    orgMnemonic: inputs.organisation_mnemonic,
    registryMnemonic: inputs.registry_mnemonic,
  };

  // -- 1. Wipe and prepare destination
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });

  // -- 2. Copy docker/ + helm/ across
  await copyTree(referenceDocker, join(target, "docker"));
  const chartName = helmChartName(inputs.organisation_mnemonic, inputs.registry_mnemonic);
  const newHelmDir = `helm/${chartName}`;
  await copyTree(referenceHelm, join(target, newHelmDir));

  // -- 3. Substitute farmer → org+mnemonic across the copied trees.
  // Order matters: per-service image-name rules MUST come before the
  // generic chart-name rule, otherwise the chart-name substitution clobbers
  // the longer image-name strings (which start with the same prefix).
  const SERVICES = ["staff-portal-api", "partner-api", "celery", "staff-portal-ui", "db-seed"] as const;
  const replacements = [
    // Per-service image names (most specific — must run first).
    // "openg2p-farmer-registry-staff-portal-api" → "<org>-<mnemonic>-staff-portal-api"
    ...SERVICES.map((svc) => ({
      find: `openg2p-farmer-registry-${svc}`,
      replace: imageName(inputs.organisation_mnemonic, inputs.registry_mnemonic, svc),
    })),
    // Helm chart name (must run AFTER per-service rules, since some image
    // names start with this prefix).
    {
      find: "openg2p-farmer-registry",
      replace: helmChartName(inputs.organisation_mnemonic, inputs.registry_mnemonic),
    },
    // Prose form — OCI image labels, READMEs, descriptions.
    {
      find: "Farmer Registry",
      replace: `${toDisplayName(inputs.registry_mnemonic)} Registry`,
    },
    // Hyphenated forms.
    {
      find: /\bfarmer-registry\b/g,
      replace: `${inputs.registry_mnemonic}-registry`,
    },
    {
      find: /\bfarmer-extension\b/g,
      replace: `${inputs.registry_mnemonic}-extension`,
    },
    // Python module path.
    {
      find: "openg2p_registry_farmer_extension",
      replace: `openg2p_registry_${inputs.registry_mnemonic_underscored}_extension`,
    },
    // Helm values literal.
    {
      find: "registryVariant: 'farmer-registry'",
      replace: `registryVariant: '${inputs.registry_mnemonic}'`,
    },
  ];
  await substituteInTree(target, replacements);

  // -- 4. Rewrite each develop.txt first line + extension dependency line.
  for (const svc of SERVICE_DIRS) {
    const developTxt = join(target, "docker", svc, "develop.txt");
    if (!(await pathExists(developTxt))) continue;
    const original = await readFile(developTxt, "utf8");
    const updated = rewriteDevelopTxt(original, svc, refs);
    if (updated !== original) await writeFile(developTxt, updated, "utf8");
  }

  // -- 5. Regenerate Helm Chart.yaml + values.yaml from inputs (overwrite the
  //       substituted-in-place versions with deterministic templates so the
  //       resource profile + production hostname land cleanly).
  await writeFile(join(target, newHelmDir, "Chart.yaml"), renderHelmChartYaml(inputs), "utf8");
  await writeFile(join(target, newHelmDir, "values.yaml"), renderHelmValuesYaml(inputs, refs), "utf8");

  // -- 6. Top-level files: docker-compose.sandbox.yaml + README + a stub
  //       .gitlab-ci.yml that disables CI (we build images locally now;
  //       leaving an active CI config would re-trigger redundant builds).
  await writeFile(
    join(target, ".gitlab-ci.yml"),
    renderDisabledCiYaml(),
    "utf8",
  );
  await writeFile(
    join(target, "docker-compose.sandbox.yaml"),
    renderDockerComposeSandboxYaml(inputs, refs),
    "utf8",
  );
  await writeFile(
    join(target, "README.md"),
    renderDeploymentReadme(inputs, refs),
    "utf8",
  );

  // Drop the upstream .github/ workflows — image builds happen on the
  // advisor host, not on CI.
  await rm(join(target, ".github"), { recursive: true, force: true });

  await appendEvent({
    jobId,
    step,
    kind: "log",
    message: `Deployment repo prepared at ${target}.`,
    data: { image_base: refs.basePath, helm_chart_dir: newHelmDir },
  });

  return { helmChartDir: newHelmDir, imageBasePath: refs.basePath };
}

/** Init git in the generated deployment dir and force-push to GitLab. */
export async function pushDeploymentRepo(args: PushDeploymentRepoArgs): Promise<{ sha: string }> {
  const gitlab = getGitLabClient();
  const authedUrl = gitlab.authenticatedHttpUrl(args.pushHttpUrl);
  // Strip the staged extension copy (added by buildAndPushImages, only
  // needed during local Docker build) before committing — the deployment
  // repo's git history shouldn't carry the extension's source.
  await rm(join(args.workspace.deployment, `${args.inputs.registry_mnemonic}-extension`), {
    recursive: true,
    force: true,
  });
  // Also strip docker/local_deps/ (populated by parse_service.py during the
  // local build) — it's a build-time artefact, not source.
  await rm(join(args.workspace.deployment, "docker", "local_deps"), { recursive: true, force: true });

  return initCommitAndPush({
    dir: args.workspace.deployment,
    pushUrl: authedUrl,
    pushUrlMaskedToken: gitlab.config.token,
    branch: "develop",
    commitMessage:
      `Initial generated deployment repo for ${args.inputs.registry_mnemonic}\n\n` +
      `Generated by G2P Advisor — Phase 2 build.\n` +
      `Images published to: ${args.imageBasePath}/<service>:develop.`,
    jobId: args.jobId,
    step: args.step,
  });
}

/**
 * Rewrite a service `develop.txt`. The format is:
 *   #!<image_tag>          (first line — emits the image)
 *   ./<package_path>       (local-path Python dep)
 *   git://<rev>//<url>     (zero or more upstream pinned deps)
 *
 * We update the first line and the local-path line; the git:// upstream lines
 * are left untouched (those are stable OpenG2P libs).
 */
function rewriteDevelopTxt(original: string, service: string, refs: ImageRefs): string {
  const lines = original.split("\n");
  if (lines[0]?.startsWith("#!")) {
    lines[0] = `#!${fullImageRef(refs, service)}`;
  }
  // The local-path reference was already swapped from `./farmer-extension` to
  // `./<mnemonic>-extension` by substituteInTree. No further work here.
  return lines.join("\n");
}

function renderDeploymentReadme(inputs: ValidatedBuildInputs, refs: ImageRefs): string {
  return `# ${inputs.registry_mnemonic}-deployment

Generated by G2P Advisor — Phase 2 build.

## What this repo is

Deployment artefacts for the customised OpenG2P registry \`${inputs.registry_mnemonic}\`:

- \`docker/\` — per-service Dockerfile + dependency spec (\`develop.txt\`).
- \`helm/openg2p-${inputs.registry_mnemonic}-registry/\` — wrapper Helm chart over \`openg2p-registry\`.
- \`docker-compose.sandbox.yaml\` — local sandbox bring-up, pulls images from GitLab Container Registry.
- \`.gitlab-ci.yml\` — CI pipeline that builds + publishes images on every push to \`develop\`.

The Python extension package lives in a sibling repo:
\`${inputs.registry_mnemonic}-extension\`. CI clones it into this workspace at
build time. To run the sandbox locally, \`docker login\` to the registry first
(see \`.env.example\`) then \`docker compose -f docker-compose.sandbox.yaml up\`.

Published image base: \`${refs.basePath}\`.
`;
}
