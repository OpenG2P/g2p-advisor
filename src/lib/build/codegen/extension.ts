/**
 * Step 4 — generate_extension_repo.
 *
 * Pipeline:
 *   1. Wipe the workspace's `extension/` dir.
 *   2. Copy the cloned reference's `farmer-extension/` tree over, renaming
 *      the inner Python-package directory to the customised one.
 *   3. Apply the deterministic substitution surface (§7 of the audit doc).
 *   4. Drop the obsolete Farmer-specific model / sample-data / configuration
 *      files — replaced wholesale by the next steps.
 *   5. Render deterministic files: pyproject.toml is updated via substitute,
 *      app.py / id_generator / register_definitions / sample-data SQL are
 *      regenerated from the Register specs.
 *   6. Invoke the build-mode LLM to produce all per-Register Python files
 *      (models, schemas, services, factory).
 *   7. Init git, commit, force-push to the GitLab extension project.
 */

import "server-only";
import { mkdir, readdir, rename, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { copyTree, substituteInTree, pathExists } from "./substitute";
import {
  BLANK_INIT_PY,
  buildRegisterSpecs,
  renderAppPy,
  renderEmptySampleDataSql,
  renderFactoryInit,
  renderIdGeneratorService,
  renderModelsBarrel,
  renderRegisterDefinitionsSql,
  renderSchemasBarrel,
  renderServicesBarrel,
  toDisplayName,
  type IdGeneratorPattern,
} from "./extensionTemplates";
import { renderFiles } from "./render";
import { initCommitAndPush } from "./git";
import {
  BUILD_EXTENSION_SYSTEM_PROMPT,
  buildExtensionUserPrompt,
} from "../../prompts/buildExtension";
import { getGitLabClient } from "../../gitlab/client";
import { appendEvent } from "../../services/buildJobs";
import type { ValidatedBuildInputs } from "../inputs";
import type { ProjectWorkspace } from "../workspace";

export interface GenerateExtensionFilesArgs {
  inputs: ValidatedBuildInputs;
  workspace: ProjectWorkspace;
  jobId: string;
  step: string;
}

export interface GeneratedExtensionResult {
  packageDir: string;
  filesGenerated: string[];
}

export interface PushExtensionRepoArgs {
  workspace: ProjectWorkspace;
  inputs: ValidatedBuildInputs;
  jobId: string;
  step: string;
  pushHttpUrl: string;
  registers: { mnemonic: string }[];
}

/**
 * Generate the extension repo's files into the workspace. Does NOT push;
 * caller runs the local compile pass between this and pushExtensionRepo.
 */
export async function generateExtensionFiles(
  args: GenerateExtensionFilesArgs,
): Promise<GeneratedExtensionResult> {
  const { inputs, workspace, jobId, step } = args;
  const referenceExt = join(workspace.reference, "farmer-extension");
  const targetExt = workspace.extension;

  const newPackageDir = `openg2p_registry_${inputs.registry_mnemonic_underscored}_extension`;

  // -- 1. Wipe and prepare destination
  await rm(targetExt, { recursive: true, force: true });
  await mkdir(targetExt, { recursive: true });

  // -- 2. Copy reference, renaming the inner package directory on the fly
  await copyTree(referenceExt, targetExt, {
    skip: () => false,
    renameTo: (rel) => {
      // Rename "src/openg2p_registry_farmer_extension/<...>" → "src/<new package dir>/<...>"
      const prefix = "src/openg2p_registry_farmer_extension";
      if (rel === prefix || rel.startsWith(`${prefix}/`)) {
        return rel.replace(prefix, `src/${newPackageDir}`);
      }
      return undefined;
    },
  });

  // -- 3. Deterministic text substitutions across the copied tree.
  // Order matters: replace the package import name BEFORE the dash-form name.
  await substituteInTree(targetExt, [
    // Python module path (underscored)
    {
      find: "openg2p_registry_farmer_extension",
      replace: newPackageDir,
    },
    // PyPI-style project name (dash form)
    {
      find: "openg2p-registry-farmer-extension",
      replace: `openg2p-registry-${inputs.registry_mnemonic}-extension`,
    },
    // Display string (Python package metadata)
    {
      find: "OpenG2P Registry Farmer Extension",
      replace: `OpenG2P Registry ${toDisplayName(inputs.registry_mnemonic)} Extension`,
    },
    // Prose form — appears in READMEs, descriptions, OCI image labels.
    // Must run before the generic farmer→mnemonic rule.
    {
      find: "Farmer Registry",
      replace: `${toDisplayName(inputs.registry_mnemonic)} Registry`,
    },
    // Generic farmer→mnemonic last (catches stray hyphenated references).
    {
      find: /\bfarmer-registry\b/g,
      replace: `${inputs.registry_mnemonic}-registry`,
    },
  ]);

  // -- 4. Drop obsolete farmer-specific files. The codegen LLM will fill the
  //       per-Register slots; the deterministic templates fill the rest.
  const obsoleteRoots = [
    `src/${newPackageDir}/register_domain/models`,
    `src/${newPackageDir}/register_domain/schemas`,
    `src/${newPackageDir}/register_domain/services`,
    `src/${newPackageDir}/register_domain/factory`,
    `src/${newPackageDir}/sample_data/register-data`,
    `src/${newPackageDir}/configurations/register-metadata`,
  ];
  for (const subdir of obsoleteRoots) {
    await rm(join(targetExt, subdir), { recursive: true, force: true });
    await mkdir(join(targetExt, subdir), { recursive: true });
  }
  // Blank Farmer-specific scaffolding subpackages (keep the dirs so existing
  // imports don't break, but drop their bodies).
  for (const subpkg of ["score_compute", "ingestion_pipeline"]) {
    const dir = join(targetExt, "src", newPackageDir, subpkg);
    if (await pathExists(dir)) {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "__init__.py"), BLANK_INIT_PY, "utf8");
    }
  }

  // -- 5. Build register specs once — used by both the LLM prompt and the
  //       deterministic templates so the two stay aligned.
  const registers = buildRegisterSpecs(inputs);
  if (registers.length === 0) {
    throw new Error(
      "generate_extension_repo: no Registers found in working_case.register_mnemonics. Codegen cannot proceed.",
    );
  }

  // ID generator
  const idPattern: IdGeneratorPattern = {
    prefixesByMnemonic: new Map(
      Object.entries(inputs.functional_id_encoding_pattern).map(([displayName, p]) => {
        const mnemonic = inputs.register_mnemonics[displayName] ?? displayName;
        return [mnemonic.toLowerCase(), { prefix: p.prefix ?? "", suffix: p.suffix ?? "" }];
      }),
    ),
  };
  await writeFile(
    join(targetExt, "src", newPackageDir, "register_domain/id_generator/g2p_id_generator_service.py"),
    renderIdGeneratorService(idPattern),
    "utf8",
  );

  // app.py
  await writeFile(
    join(targetExt, "src", newPackageDir, "app.py"),
    renderAppPy({
      registers,
      registryMnemonicUnderscored: inputs.registry_mnemonic_underscored,
      packagePathDot: newPackageDir,
    }),
    "utf8",
  );

  // g2p_register_definitions.sql
  await writeFile(
    join(targetExt, "src", newPackageDir, "configurations/register-metadata/g2p_register_definitions.sql"),
    renderRegisterDefinitionsSql(registers),
    "utf8",
  );

  // Sample-data SQL (one empty file per Register)
  for (const r of registers) {
    await writeFile(
      join(
        targetExt,
        "src",
        newPackageDir,
        `sample_data/register-data/g2p_register_${r.table_plural}.sql`,
      ),
      renderEmptySampleDataSql(r),
      "utf8",
    );
  }

  // Patch the version path in pyproject.toml — substituteInTree already swapped
  // the package directory name, so [tool.hatch.version].path now points at the
  // renamed package's __init__.py. No further edit needed.

  // -- 6. LLM call — generate per-Register Python source.
  // BATCHED: one submit_files call per Register. A single combined call
  // doesn't fit in any model's output budget once you have more than ~3
  // Registers (each Register produces ~5 files of 100-200 lines), so we
  // loop. The cross-Register barrel files (`__init__.py` re-exports +
  // factory dispatch) are produced deterministically below — the LLM only
  // sees one Register at a time and can't write a correct barrel itself.
  const allGeneratedFiles: string[] = [];
  for (let i = 0; i < registers.length; i++) {
    const r = registers[i];
    await appendEvent({
      jobId,
      step,
      kind: "log",
      message: `[${i + 1}/${registers.length}] Generating Python sources for Register "${r.mnemonic}"…`,
    });
    const result = await renderFiles({
      jobId,
      step,
      targetRoot: join(targetExt, "src", newPackageDir),
      systemPrompt: BUILD_EXTENSION_SYSTEM_PROMPT,
      userPrompt: buildExtensionUserPrompt({
        registry_mnemonic: inputs.registry_mnemonic,
        registry_mnemonic_underscored: inputs.registry_mnemonic_underscored,
        registers: [r],
      }),
      maxOutputTokens: 8_000,
    });
    for (const f of result.files) allGeneratedFiles.push(f.path);
  }

  // -- 6a. Defensive rename: Python module names cannot contain hyphens.
  // The codegen prompt asks for underscored filenames, but the LLM has been
  // observed to produce `education-records.py` when the mnemonic is
  // `education-records`. Rename any `*-*.py` files in the per-Register
  // subdirectories to their underscored form so imports work and the
  // deterministic barrels (which always use the underscored form) resolve.
  for (const sub of ["models", "schemas", "services"]) {
    const dir = join(targetExt, "src", newPackageDir, "register_domain", sub);
    let entries: string[] = [];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".py") || !name.includes("-")) continue;
      const renamed = name.replace(/-/g, "_");
      if (renamed === name) continue;
      await rename(join(dir, name), join(dir, renamed));
      await appendEvent({
        jobId,
        step,
        kind: "log",
        message: `Renamed ${sub}/${name} → ${sub}/${renamed} (Python module names cannot contain hyphens).`,
      });
    }
  }

  // -- 6b. Deterministic barrel files (cross-Register __init__.py exports).
  // The LLM doesn't generate these because it only sees one Register at a
  // time per call.
  await writeFile(
    join(targetExt, "src", newPackageDir, "register_domain/models/__init__.py"),
    renderModelsBarrel(registers),
    "utf8",
  );
  await writeFile(
    join(targetExt, "src", newPackageDir, "register_domain/schemas/__init__.py"),
    renderSchemasBarrel(registers),
    "utf8",
  );
  await writeFile(
    join(targetExt, "src", newPackageDir, "register_domain/services/__init__.py"),
    renderServicesBarrel(registers),
    "utf8",
  );
  await writeFile(
    join(targetExt, "src", newPackageDir, "register_domain/factory/__init__.py"),
    renderFactoryInit(registers),
    "utf8",
  );
  await appendEvent({
    jobId,
    step,
    kind: "log",
    message: `Wrote 4 cross-Register barrel files (models/, schemas/, services/, factory/ __init__.py).`,
  });

  return {
    packageDir: newPackageDir,
    filesGenerated: allGeneratedFiles,
  };
}

/** Init git in the generated extension dir and force-push to GitLab. */
export async function pushExtensionRepo(args: PushExtensionRepoArgs): Promise<{ sha: string }> {
  const gitlab = getGitLabClient();
  const authedUrl = gitlab.authenticatedHttpUrl(args.pushHttpUrl);
  return initCommitAndPush({
    dir: args.workspace.extension,
    pushUrl: authedUrl,
    pushUrlMaskedToken: gitlab.config.token,
    branch: "develop",
    commitMessage:
      `Initial generated extension for ${args.inputs.registry_mnemonic}\n\n` +
      `Generated by G2P Advisor — Phase 2 build.\n` +
      `Registers: ${args.registers.map((r) => r.mnemonic).join(", ")}.`,
    jobId: args.jobId,
    step: args.step,
  });
}

/** Verify a generated module has at least the expected entry-point file. */
export async function verifyExtensionModule(targetExt: string, packageDir: string): Promise<void> {
  const initPath = join(targetExt, "src", packageDir, "__init__.py");
  if (!(await pathExists(initPath))) {
    throw new Error(`Extension package init missing at ${initPath} after copy + rename.`);
  }
  const body = await readFile(initPath, "utf8");
  if (!body) {
    throw new Error(`Extension package init at ${initPath} is empty after copy.`);
  }
}
