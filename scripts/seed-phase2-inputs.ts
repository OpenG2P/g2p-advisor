/**
 * Seed a project's working_case with a known-good Phase 2 input set so the
 * Phase 2 build orchestrator has everything it needs and can run end-to-end.
 *
 * Until the Phase 2 chat handler lands, there's no UI path to record these
 * facts; this script is the testing escape hatch.
 *
 * Usage:
 *   npm run seed:phase2 -- \
 *     --project <project-uuid> \
 *     --gitlab-handle <your-gitlab-username> \
 *     --gitlab-email <your-email>
 *
 * Optional flags:
 *   --mnemonic <name>       Defaults to "health-worker".
 *   --advance-phase         Bumps current_phase to 2 if it's lower (default: leave unchanged).
 *   --dry-run               Print the merged working_case without writing.
 *
 * The script MERGES into the existing working_case rather than replacing it,
 * so Phase 1 answers stay intact. It also clears the gate keys that drive
 * Phase 2 conditional requirements (notification_triggering_events,
 * existing_system_to_replace) — that way the build doesn't demand
 * notification_payloads / migration_plan_summary unless you set them yourself.
 */

import "dotenv/config";
import { Pool } from "pg";

interface Args {
  projectId: string;
  gitlabHandle: string;
  gitlabEmail: string;
  mnemonic: string;
  orgMnemonic: string;
  advancePhase: boolean;
  dryRun: boolean;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const out: Partial<Args> = {
    mnemonic: "health-worker",
    orgMnemonic: "openg2p",
    advancePhase: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => {
      const v = argv[++i];
      if (!v) {
        console.error(`Flag ${a} requires a value.`);
        process.exit(2);
      }
      return v;
    };
    switch (a) {
      case "--project":
        out.projectId = next();
        break;
      case "--gitlab-handle":
        out.gitlabHandle = next();
        break;
      case "--gitlab-email":
        out.gitlabEmail = next();
        break;
      case "--mnemonic":
        out.mnemonic = next();
        break;
      case "--org-mnemonic":
        out.orgMnemonic = next();
        break;
      case "--advance-phase":
        out.advancePhase = true;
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
  if (!out.projectId || !out.gitlabHandle || !out.gitlabEmail) {
    console.error("Missing required flag(s).");
    printUsage();
    process.exit(2);
  }
  return out as Args;
}

function printUsage(): void {
  console.log(`
Seed a project's working_case with a Phase 2 build input set.

  npm run seed:phase2 -- \\
    --project <project-uuid> \\
    --gitlab-handle <your-gitlab-username> \\
    --gitlab-email <your-email> \\
    [--mnemonic health-worker] \\
    [--org-mnemonic openg2p] \\
    [--advance-phase] \\
    [--dry-run]

--mnemonic     short ID for the registry (drives repo + Python package names).
--org-mnemonic short ID for the implementing organisation (e.g. "doh" for
               Department of Health). Becomes the leading segment of every
               generated Docker image NAME: <org>-<mnemonic>-<service>:develop.
`);
}

function buildPhase2Inputs(args: Args): Record<string, unknown> {
  const m = args.mnemonic;
  const display = "Health Workers Register";
  return {
    // Build identity
    organisation_mnemonic: args.orgMnemonic,
    registry_mnemonic: m,
    registry_logo_small: { filename: "logo-small.png", note: "stub for codegen testing" },
    registry_logo_medium: { filename: "logo-medium.png", note: "stub for codegen testing" },
    ui_theme: "Default OpenG2P theme",
    register_mnemonics: { [display]: m },

    // Schema and constraints — one Register, five plain columns.
    register_columns: {
      [display]: [
        { column_name: "first_name", type: "varchar" },
        { column_name: "last_name", type: "varchar" },
        { column_name: "phone", type: "varchar" },
        { column_name: "district", type: "varchar" },
        { column_name: "hire_date", type: "date" },
      ],
    },
    attribute_constraints: {
      [display]: {
        first_name: { nullable: false, default: null },
        last_name: { nullable: false, default: null },
        phone: { nullable: true, default: null },
        district: { nullable: true, default: null },
        hire_date: { nullable: true, default: null },
      },
    },
    database_constraints: [],

    // Functional ID — simple sequential pattern.
    functional_id_encoding_pattern: {
      [display]: {
        prefix: "HW-",
        suffix: "",
        separator: "",
        body_kind: "sequential",
        body_length: 8,
      },
    },

    // Deployment shape.
    production_domain_name: [`staff.${m}.example.gov`, `partner.${m}.example.gov`],
    sandbox_base_domain: `${m}.local`,
    helm_resource_profile: "small",

    // GitLab workspace.
    gitlab_user_handle: args.gitlabHandle,
    gitlab_user_email: args.gitlabEmail,

    // Phase-1-derived; harmless to overwrite, the validator only reads it
    // for replicas heuristics in v0.2.
    record_scale_5_year_estimate: 50000,
  };
}

/**
 * Phase 2's conditional checks fire when Phase 1 captured certain triggers.
 * For a clean test run we clear those triggers so the build doesn't demand
 * the conditional answers (notification_payloads, migration_plan_summary).
 */
function gateKeysToClear(): string[] {
  return ["notification_triggering_events", "existing_system_to_replace"];
}

async function main(): Promise<void> {
  const args = parseArgs();
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Copy .env.example to .env first.");
    process.exit(1);
  }
  const pool = new Pool({ connectionString: url });

  const before = await pool.query<{
    id: string;
    name: string;
    current_phase: number;
    working_case: Record<string, unknown>;
  }>(`SELECT id, name, current_phase, working_case FROM projects WHERE id = $1`, [args.projectId]);
  if (before.rows.length === 0) {
    console.error(`No project with id=${args.projectId}.`);
    process.exit(1);
  }
  const project = before.rows[0];
  const existing = project.working_case ?? {};
  const seeded = buildPhase2Inputs(args);
  const merged: Record<string, unknown> = { ...existing, ...seeded };
  for (const k of gateKeysToClear()) delete merged[k];

  console.log(`Project:  ${project.name}  (${project.id})`);
  console.log(`Current phase: ${project.current_phase}`);
  console.log("");
  console.log("Will set the following keys in working_case:");
  for (const k of Object.keys(seeded).sort()) {
    const v = seeded[k];
    const summary = typeof v === "string" || typeof v === "number" || typeof v === "boolean"
      ? String(v)
      : Array.isArray(v)
        ? `[${(v as unknown[]).length} items]`
        : `{${Object.keys(v as object).length} keys}`;
    console.log(`  • ${k.padEnd(36)} ${summary}`);
  }
  console.log("");
  console.log(`Will clear gate keys: ${gateKeysToClear().join(", ")}.`);
  if (args.advancePhase && project.current_phase < 2) {
    console.log(`Will advance current_phase ${project.current_phase} → 2.`);
  }
  console.log("");

  if (args.dryRun) {
    console.log("Dry run — no DB write.");
    await pool.end();
    return;
  }

  const newPhase = args.advancePhase ? Math.max(project.current_phase, 2) : project.current_phase;
  await pool.query(
    `UPDATE projects SET working_case = $2, current_phase = $3, updated_at = NOW() WHERE id = $1`,
    [args.projectId, JSON.stringify(merged), newPhase],
  );

  console.log("✓ working_case updated.");
  if (newPhase !== project.current_phase) console.log(`✓ current_phase set to ${newPhase}.`);
  console.log("");
  console.log("Now reload the project's Phase 2 view in the UI and click Start build.");
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
