/**
 * Full Phase 2 cleanup for a single project. Phase 1 state stays intact.
 *
 * Usage:
 *   npm run cleanup:phase2 -- --project <project-uuid>
 *
 * Optional flags:
 *   --keep-gitlab-repos  Skip deleting the GitLab repos (just clean DB + local fs).
 *   --keep-workspace     Skip wiping the local workspace dir.
 *   --keep-current-phase Don't roll current_phase back to 2 (leave as-is).
 *   --dry-run            Print what would be done; touch nothing.
 *
 * Side effects when run without flags:
 *   1. TRUNCATE build_jobs + build_job_events (whole tables — cascades to
 *      every project's runs; safe because Phase 2 history is per-build).
 *   2. UPDATE projects: strip every Phase 2 working_case key for this project,
 *      cap current_phase at 2.
 *   3. rm -rf <WORKSPACE_PATH>/<project-dir> (local generated trees, clones).
 *   4. DELETE the project's GitLab repos:
 *        openg2p/g2p-advisor/<handle>/<mnemonic>-extension
 *        openg2p/g2p-advisor/<handle>/<mnemonic>-deployment
 *      — using <handle> + <mnemonic> from working_case BEFORE stripping.
 *
 * What's NOT touched:
 *   - The project row itself
 *   - Phase 1 working_case keys (country, registers list, etc.)
 *   - Phase 1 chat history / approved reports
 *   - The user's GitLab subgroup (re-used across cleanups)
 *   - Other projects' workspaces
 */

import "dotenv/config";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Pool } from "pg";

interface Args {
  projectId: string;
  keepGitlabRepos: boolean;
  keepWorkspace: boolean;
  keepCurrentPhase: boolean;
  clearMessages: boolean;
  dryRun: boolean;
}

const PHASE2_KEYS = [
  "organisation_mnemonic",
  "registry_mnemonic",
  "registry_logo_small",
  "registry_logo_medium",
  "register_mnemonics",
  "register_columns",
  "attribute_constraints",
  "database_constraints",
  "functional_id_encoding_pattern",
  "notification_payloads",
  "production_domain_name",
  "sandbox_base_domain",
  "helm_resource_profile",
  "migration_plan_summary",
  "gitlab_user_handle",
  "gitlab_user_email",
  "ui_theme",
  "record_scale_5_year_estimate",
];

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const out: Partial<Args> = {
    keepGitlabRepos: false,
    keepWorkspace: false,
    keepCurrentPhase: false,
    clearMessages: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--project":
        out.projectId = argv[++i];
        break;
      case "--keep-gitlab-repos":
        out.keepGitlabRepos = true;
        break;
      case "--keep-workspace":
        out.keepWorkspace = true;
        break;
      case "--keep-current-phase":
        out.keepCurrentPhase = true;
        break;
      case "--clear-messages":
        out.clearMessages = true;
        break;
      case "--dry-run":
        out.dryRun = true;
        break;
      case "-h":
      case "--help":
        printUsage();
        process.exit(0);
      default:
        console.error(`Unknown flag: ${a}`);
        printUsage();
        process.exit(2);
    }
  }
  if (!out.projectId) {
    console.error("Missing --project <uuid>.");
    printUsage();
    process.exit(2);
  }
  return out as Args;
}

function printUsage(): void {
  console.log(`
Full Phase 2 cleanup for one project. Leaves Phase 1 state intact by default.

  npm run cleanup:phase2 -- --project <project-uuid> \\
    [--keep-gitlab-repos] [--keep-workspace] [--keep-current-phase] \\
    [--clear-messages] [--dry-run]

--clear-messages    ALSO delete this project's chat history (project_messages
                    rows). Use this when the chat has accumulated stale Phase
                    2/3 hallucinations that the LLM keeps replaying. The
                    captured Phase 1 facts in working_case are NOT touched —
                    only the back-and-forth messages.
`);
}

function workspaceBase(): string {
  if (process.env.WORKSPACE_PATH) return resolve(process.env.WORKSPACE_PATH);
  return resolve(process.cwd(), "workspace");
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]+/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 30) || "project"
  );
}

function projectWorkspaceDirName(projectId: string, projectName: string): string {
  const shortId = projectId.replace(/-/g, "").slice(0, 6);
  return `${slugify(projectName)}-${shortId}`;
}

async function deleteGitLabProject(
  apiUrl: string,
  token: string,
  fullPath: string,
): Promise<{ status: number; body: string }> {
  const res = await fetch(`${apiUrl}/projects/${encodeURIComponent(fullPath)}`, {
    method: "DELETE",
    headers: { "PRIVATE-TOKEN": token },
  });
  return { status: res.status, body: await res.text() };
}

async function main(): Promise<void> {
  const args = parseArgs();
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Copy .env.example to .env first.");
    process.exit(1);
  }

  const pool = new Pool({ connectionString: url });

  // 1. Look up the project (need name + working_case before we strip).
  const projRows = await pool.query<{
    id: string;
    name: string;
    current_phase: number;
    working_case: Record<string, unknown>;
  }>(`SELECT id, name, current_phase, working_case FROM projects WHERE id = $1`, [args.projectId]);
  if (projRows.rows.length === 0) {
    console.error(`No project with id=${args.projectId}.`);
    process.exit(1);
  }
  const project = projRows.rows[0];
  const wc = project.working_case ?? {};
  const handle = (wc.gitlab_user_handle as string | undefined)?.toLowerCase();
  const mnemonic = wc.registry_mnemonic as string | undefined;

  console.log(`Project:        ${project.name}  (${project.id})`);
  console.log(`Current phase:  ${project.current_phase}`);
  console.log(`GitLab handle:  ${handle ?? "<not recorded — repos won't be auto-deleted>"}`);
  console.log(`Mnemonic:       ${mnemonic ?? "<not recorded>"}`);
  console.log("");

  const phase2KeysPresent = PHASE2_KEYS.filter((k) => k in wc);
  console.log(`DB cleanup:`);
  console.log(`  · TRUNCATE build_jobs + build_job_events (all rows in both tables)`);
  console.log(`  · Strip ${phase2KeysPresent.length} Phase 2 keys from this project's working_case:`);
  console.log(`      ${phase2KeysPresent.join(", ") || "<none>"}`);
  if (!args.keepCurrentPhase) {
    const newPhase = Math.min(project.current_phase, 2);
    console.log(`  · current_phase: ${project.current_phase} → ${newPhase}`);
  }
  console.log("");

  console.log(`Chat history cleanup:`);
  if (args.clearMessages) {
    console.log(`  · DELETE all project_messages rows for project ${project.id} (Phase 1 working_case stays).`);
  } else {
    console.log(`  · skipped (pass --clear-messages to also wipe chat history).`);
  }
  console.log("");

  const wsRoot = join(workspaceBase(), projectWorkspaceDirName(project.id, project.name));
  console.log(`Workspace cleanup:`);
  if (args.keepWorkspace) {
    console.log(`  · skipped (--keep-workspace)`);
  } else {
    console.log(`  · rm -rf ${wsRoot}`);
  }
  console.log("");

  console.log(`GitLab cleanup:`);
  if (args.keepGitlabRepos) {
    console.log(`  · skipped (--keep-gitlab-repos)`);
  } else if (!handle || !mnemonic) {
    console.log(`  · skipped (no handle/mnemonic in working_case — nothing to target)`);
  } else if (!process.env.GITLAB_TOKEN) {
    console.log(`  · skipped (GITLAB_TOKEN not set in env)`);
  } else {
    const apiUrl = (process.env.GITLAB_API_URL ?? "https://gitlab.com/api/v4").replace(/\/+$/, "");
    const parent = (process.env.GITLAB_PARENT_GROUP ?? "openg2p/g2p-advisor")
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    for (const slug of [`${mnemonic}-extension`, `${mnemonic}-deployment`]) {
      console.log(`  · DELETE ${apiUrl}/projects/${parent}/${handle}/${slug}`);
    }
  }
  console.log("");

  if (args.dryRun) {
    console.log("Dry run — no changes made.");
    await pool.end();
    return;
  }

  // -- Apply --

  console.log("Applying…");

  // 1. DB.
  await pool.query(`TRUNCATE TABLE build_job_events, build_jobs RESTART IDENTITY CASCADE`);
  console.log("  ✓ build_jobs + build_job_events truncated.");

  let stripExpr = "working_case";
  for (const k of PHASE2_KEYS) stripExpr += ` - ${pgQuote(k)}`;
  if (args.keepCurrentPhase) {
    await pool.query(`UPDATE projects SET working_case = ${stripExpr}, updated_at = NOW() WHERE id = $1`, [
      args.projectId,
    ]);
  } else {
    await pool.query(
      `UPDATE projects SET working_case = ${stripExpr}, current_phase = LEAST(current_phase, 2), updated_at = NOW() WHERE id = $1`,
      [args.projectId],
    );
  }
  console.log("  ✓ working_case Phase 2 keys stripped.");

  if (args.clearMessages) {
    const { rowCount } = await pool.query(`DELETE FROM project_messages WHERE project_id = $1`, [
      args.projectId,
    ]);
    console.log(`  ✓ Deleted ${rowCount ?? 0} project_messages row(s).`);
  }

  // 2. Workspace.
  if (!args.keepWorkspace) {
    await rm(wsRoot, { recursive: true, force: true });
    console.log(`  ✓ Workspace deleted: ${wsRoot}`);
  }

  // 3. GitLab.
  if (!args.keepGitlabRepos && handle && mnemonic && process.env.GITLAB_TOKEN) {
    const apiUrl = (process.env.GITLAB_API_URL ?? "https://gitlab.com/api/v4").replace(/\/+$/, "");
    const parent = (process.env.GITLAB_PARENT_GROUP ?? "openg2p/g2p-advisor")
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    for (const slug of [`${mnemonic}-extension`, `${mnemonic}-deployment`]) {
      const fullPath = `${parent}/${handle}/${slug}`;
      const { status, body } = await deleteGitLabProject(apiUrl, process.env.GITLAB_TOKEN, fullPath);
      if (status === 202 || status === 204) {
        console.log(`  ✓ DELETE ${fullPath} accepted (status=${status}).`);
      } else if (status === 404) {
        console.log(`  · ${fullPath} already absent (404).`);
      } else {
        console.warn(`  ! ${fullPath} returned ${status}: ${body.slice(0, 200)}`);
      }
    }
  }

  await pool.end();
  console.log("");
  console.log("Phase 2 cleanup complete. Reload the project's Phase 2 view in the UI.");
}

function pgQuote(s: string): string {
  // Escape single quotes the cheap way; key names are alphanumeric + underscore.
  return `'${s.replace(/'/g, "''")}'`;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
