/**
 * Validate that a project's working_case has every input the Phase 2 build
 * orchestrator needs BEFORE it starts. Linear job + abort-on-error means we
 * cannot recover from a missing input mid-flight; the orchestrator refuses
 * to start unless validation passes.
 *
 * Source of truth for the required key list is the playbook
 * (use-case-implementation.md, Phase 2 → Discovery items). When a new item
 * is added there, add the key here and update the codegen consumer.
 */

import "server-only";
import type { ProjectDTO } from "../types";

export interface MissingInput {
  key: string;
  hint: string;
}

export interface ValidatedBuildInputs {
  /**
   * Short identifier for the implementing organisation (Department of Health,
   * a National Statistical Office, etc.). Used to namespace generated Docker
   * image names and Helm chart names so they read as "this org's customised
   * registry" rather than "OpenG2P's generic registry".
   */
  organisation_mnemonic: string;
  registry_mnemonic: string;
  registry_mnemonic_underscored: string;
  ui_theme: string | null;
  registry_logo_small: unknown; // file ref shape decided by docExtract pipeline
  registry_logo_medium: unknown;
  register_mnemonics: Record<string, string>;
  register_columns: Record<string, Array<{ column_name: string; type: string }>>;
  attribute_constraints: Record<string, Record<string, { nullable: boolean; default: unknown }>>;
  database_constraints: unknown[];
  functional_id_encoding_pattern: Record<
    string,
    { prefix: string; suffix: string; separator?: string; body_kind?: string; body_length?: number }
  >;
  notification_payloads: Record<string, { sms?: unknown; email?: unknown }> | null;
  production_domain_name: string[];
  sandbox_base_domain: string | null;
  helm_resource_profile: unknown;
  migration_plan_summary: string | null;
  gitlab_user_handle: string;
  gitlab_user_email: string;
  /** Pulled forward from Phase 1 — informs replicas. */
  record_scale_5_year_estimate: number | null;
}

interface RequiredKey {
  key: keyof ValidatedBuildInputs;
  hint: string;
  /**
   * When true, an empty array / empty object counts as "recorded" so long
   * as the key is set in working_case. Used for items where empty is a
   * legitimate answer (e.g. a small Register with no foreign keys).
   */
  allowEmpty?: boolean;
}

const REQUIRED_KEYS: ReadonlyArray<RequiredKey> = [
  {
    key: "organisation_mnemonic",
    hint: "short identifier for the implementing organisation, lowercase + hyphens, 2–15 chars (e.g. 'doh' for Department of Health)",
  },
  { key: "registry_mnemonic", hint: "lowercase-and-hyphens identifier, 3–30 chars" },
  { key: "registry_logo_small", hint: "small logo image file" },
  { key: "registry_logo_medium", hint: "medium logo image file" },
  { key: "register_mnemonics", hint: "map of register/table name → mnemonic" },
  { key: "register_columns", hint: "map of register/table name → list of {column_name, type}" },
  {
    key: "attribute_constraints",
    hint: "map of register → column → {nullable, default}",
  },
  {
    key: "database_constraints",
    hint: "list of foreign-key / unique / check constraints (use [] if there are none)",
    allowEmpty: true,
  },
  {
    key: "functional_id_encoding_pattern",
    hint: "map of register → {prefix, suffix, separator, body_kind, body_length}",
  },
  { key: "production_domain_name", hint: "list of public hostnames" },
  {
    key: "helm_resource_profile",
    hint: "t-shirt size or per-component {replicas, cpu, memory}",
  },
  {
    key: "gitlab_user_handle",
    hint: "implementer's gitlab.com username",
  },
  {
    key: "gitlab_user_email",
    hint: "implementer's email address (added as Developer on the generated projects)",
  },
];

const REGISTRY_MNEMONIC_RE = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;
const ORGANISATION_MNEMONIC_RE = /^[a-z][a-z0-9-]{0,13}[a-z0-9]$/;
const GITLAB_HANDLE_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.\-]{1,253}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validate the project's working_case and return a typed view ready for
 * the orchestrator. Throws BuildInputsMissingError if any required input is
 * missing or malformed. The error carries the full list so the UI can show
 * everything at once.
 */
export class BuildInputsMissingError extends Error {
  constructor(public readonly missing: MissingInput[]) {
    super(
      `Phase 2 cannot start — ${missing.length} input(s) missing or invalid:\n` +
        missing.map((m) => `  • ${m.key}: ${m.hint}`).join("\n"),
    );
    this.name = "BuildInputsMissingError";
  }
}

function isPresent(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

function asString(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  return null;
}

function asStringArray(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out = v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
  return out.length > 0 ? out : null;
}

function asNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function underscored(mnemonic: string): string {
  return mnemonic.replace(/-/g, "_");
}

export function validateBuildInputs(project: ProjectDTO): ValidatedBuildInputs {
  const wc = (project.working_case ?? {}) as Record<string, unknown>;
  const missing: MissingInput[] = [];

  for (const { key, hint, allowEmpty } of REQUIRED_KEYS) {
    const recorded = allowEmpty ? key in wc && wc[key] !== null && wc[key] !== undefined : isPresent(wc[key]);
    if (!recorded) missing.push({ key, hint });
  }

  // Conditional: notification_payloads required only when Phase 1 captured
  // any triggering events.
  const notificationEvents = wc.notification_triggering_events;
  if (isPresent(notificationEvents) && !isPresent(wc.notification_payloads)) {
    missing.push({
      key: "notification_payloads",
      hint:
        "Phase 1 captured notification_triggering_events; provide SMS/Email " +
        "payload templates for each event.",
    });
  }

  // Conditional: migration_plan_summary required when an existing system is
  // being replaced.
  const existingSystem = wc.existing_system_to_replace;
  if (isPresent(existingSystem) && !isPresent(wc.migration_plan_summary)) {
    missing.push({
      key: "migration_plan_summary",
      hint:
        "Phase 1 indicated an existing system is being replaced; summarise the " +
        "cutover plan in one paragraph.",
    });
  }

  // Validate the simple-shape items we lean on heavily downstream.
  const organisation_mnemonic = asString(wc.organisation_mnemonic);
  if (organisation_mnemonic && !ORGANISATION_MNEMONIC_RE.test(organisation_mnemonic)) {
    missing.push({
      key: "organisation_mnemonic",
      hint: "must be lowercase letters, digits, and hyphens; 2–15 chars; cannot start or end with a hyphen.",
    });
  }

  const registry_mnemonic = asString(wc.registry_mnemonic);
  if (registry_mnemonic && !REGISTRY_MNEMONIC_RE.test(registry_mnemonic)) {
    missing.push({
      key: "registry_mnemonic",
      hint:
        "must be lowercase letters, digits, and hyphens; 3–30 chars; cannot start " +
        "or end with a hyphen.",
    });
  }
  if (registry_mnemonic?.includes("registry")) {
    missing.push({
      key: "registry_mnemonic",
      hint: 'must not contain the word "registry" — image names already include it.',
    });
  }

  const gitlab_user_handle = asString(wc.gitlab_user_handle);
  if (gitlab_user_handle && !GITLAB_HANDLE_RE.test(gitlab_user_handle)) {
    missing.push({
      key: "gitlab_user_handle",
      hint: "must match GitLab username rules.",
    });
  }

  const gitlab_user_email = asString(wc.gitlab_user_email);
  if (gitlab_user_email && !EMAIL_RE.test(gitlab_user_email)) {
    missing.push({
      key: "gitlab_user_email",
      hint: "must be a valid email address.",
    });
  }

  const production_domain_name = asStringArray(wc.production_domain_name);
  if (isPresent(wc.production_domain_name) && !production_domain_name) {
    missing.push({
      key: "production_domain_name",
      hint: "must be a non-empty list of hostnames.",
    });
  }

  if (missing.length > 0) throw new BuildInputsMissingError(missing);

  // Past the gate — narrow the types. We trust the shapes recorded by Phase 1
  // (the recording tools enforce schemas at write time).
  return {
    organisation_mnemonic: organisation_mnemonic!,
    registry_mnemonic: registry_mnemonic!,
    registry_mnemonic_underscored: underscored(registry_mnemonic!),
    ui_theme: asString(wc.ui_theme),
    registry_logo_small: wc.registry_logo_small,
    registry_logo_medium: wc.registry_logo_medium,
    register_mnemonics: wc.register_mnemonics as Record<string, string>,
    register_columns: wc.register_columns as ValidatedBuildInputs["register_columns"],
    attribute_constraints: wc.attribute_constraints as ValidatedBuildInputs["attribute_constraints"],
    database_constraints: wc.database_constraints as unknown[],
    functional_id_encoding_pattern:
      wc.functional_id_encoding_pattern as ValidatedBuildInputs["functional_id_encoding_pattern"],
    notification_payloads:
      (wc.notification_payloads as ValidatedBuildInputs["notification_payloads"]) ?? null,
    production_domain_name: production_domain_name!,
    sandbox_base_domain: asString(wc.sandbox_base_domain),
    helm_resource_profile: wc.helm_resource_profile,
    migration_plan_summary: asString(wc.migration_plan_summary),
    gitlab_user_handle: gitlab_user_handle!,
    gitlab_user_email: gitlab_user_email!,
    record_scale_5_year_estimate: asNumber(wc.record_scale_5_year_estimate),
  };
}
