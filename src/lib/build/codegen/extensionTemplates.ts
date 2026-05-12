/**
 * Deterministic extension-repo file regeneration. These are the files where
 * the contract is precise enough that templating beats invoking the LLM:
 *
 *   - app.py                                          (imports + migrate_database body)
 *   - register_domain/id_generator/g2p_id_generator_service.py
 *   - configurations/register-metadata/g2p_register_definitions.sql
 *   - sample_data/register-data/g2p_register_<entity>.sql
 *   - score_compute/__init__.py                       (blanked — Farmer-specific scaffold)
 *   - score_compute/services/__init__.py
 *   - ingestion_pipeline/__init__.py
 *   - ingestion_pipeline/enricher_services/__init__.py (if it exists)
 *   - pyproject.toml                                  (handled inline by the caller via substitute)
 */

import "server-only";
import type { RegisterSpec } from "../../prompts/buildExtension";
import type { ValidatedBuildInputs } from "../inputs";

export interface IdGeneratorPattern {
  /** Lowercased mnemonic → IdAffix prefix/suffix. */
  prefixesByMnemonic: Map<string, { prefix: string; suffix: string }>;
}

/**
 * Render the body of `register_domain/id_generator/g2p_id_generator_service.py`.
 * Mirrors the upstream class signature exactly; only the dispatch chain
 * changes per build.
 */
export function renderIdGeneratorService(pattern: IdGeneratorPattern): string {
  const branches: string[] = [];
  for (const [mnemonic, affix] of pattern.prefixesByMnemonic) {
    branches.push(
      `        if mnemonic == ${JSON.stringify(mnemonic)}:\n` +
        `            return IdAffix(prefix=${JSON.stringify(affix.prefix)}, suffix=${JSON.stringify(affix.suffix)})`,
    );
  }
  const branchBlock = branches.length > 0 ? branches.join("\n\n") + "\n\n" : "";

  return `from .g2p_id_generator_service import G2PIdGeneratorService
from openg2p_fastapi_common.service import BaseService
from openg2p_registry_core.interfaces import G2PIdGeneratorInterface, IdAffix
from openg2p_registry_core.models.g2p_register import G2PRegister


class G2PIdGeneratorService(BaseService, G2PIdGeneratorInterface):

    def generate_prefix_suffix(
        self, g2p_register: G2PRegister, register_mnemonic: str
    ) -> IdAffix:
        mnemonic = (register_mnemonic or "").lower()

${branchBlock}        return IdAffix(prefix="DEFAULT-", suffix="")
`;
}

/**
 * Render `app.py`. The Initializer wires the domain factory + per-Register
 * services, and migrate_database registers every model in dependency order.
 */
export function renderAppPy(args: {
  registers: RegisterSpec[];
  registryMnemonicUnderscored: string;
  packagePathDot: string; // e.g. "openg2p_registry_health_worker_extension"
}): string {
  const modelImports = args.registers
    .map(
      (r) =>
        `    G2PRegister${r.pascal}, G2PRegisterHistory${r.pascal}, G2PIntakeForm${r.pascal},`,
    )
    .join("\n");
  const serviceImports = args.registers
    .map((r) => `G2PRegisterDomainService${r.pascal}`)
    .join(", ");
  const serviceInits = args.registers
    .map((r) => `        G2PRegisterDomainService${r.pascal}()`)
    .join("\n");
  const migrateBody = args.registers
    .flatMap((r) => [
      `            await G2PRegister${r.pascal}.create_migrate()`,
      `            await G2PRegisterHistory${r.pascal}.create_migrate()`,
      `            await G2PIntakeForm${r.pascal}.create_migrate()`,
    ])
    .join("\n");

  return `# ruff: noqa: E402
import asyncio
import logging

from .config import Settings

_config = Settings.get_config()

from openg2p_fastapi_common.app import Initializer as BaseInitializer
from openg2p_registry_core.app import Initializer as CoreInitializer

from .register_domain.models import (
${modelImports}
)
from .register_domain.factory import G2PRegisterDomainFactory
from .register_domain.services import ${serviceImports}

_logger = logging.getLogger(_config.logging_default_logger_name)


class Initializer(BaseInitializer):
    def initialize(self, **kwargs):
        super().initialize()
        CoreInitializer().initialize()

        G2PRegisterDomainFactory()
${serviceInits}

    def migrate_database(self, args):

        async def migrate():
            _logger.info("Migrating extensions database")

${migrateBody}

        asyncio.run(migrate())
`;
}

/**
 * Render `g2p_register_definitions.sql` — one row per Register/Table.
 * Top-level Registers have master_register_id NULL; supporting Tables point
 * at their parent's register_id.
 *
 * For v0.2 we keep the hierarchy flat (every Register is top-level). When
 * Phase 1 captures the explicit parent/child relationship, this lifts.
 */
export function renderRegisterDefinitionsSql(registers: RegisterSpec[]): string {
  const rows: string[] = [];
  for (let i = 0; i < registers.length; i++) {
    const r = registers[i];
    const id = i + 1;
    rows.push(
      `(${id}, '${r.mnemonic}', ${sqlString(r.display_name)}, ${sqlString(`${r.display_name} register`)}, NULL, ${id}, 'primary', NULL, NULL, NULL, false, true, 0.85, true)`,
    );
  }

  return `-- Generated by G2P Advisor — Phase 2 build.
-- One row per Register; master_register_id NULL means "top-level".

INSERT INTO "public"."g2p_register_definitions" (
  "register_id", "register_mnemonic", "register_subject", "register_description",
  "master_register_id", "register_rank", "register_purpose",
  "program_id", "program_mnemonic", "register_icon",
  "has_image", "dedup_is_enabled", "dedup_threshold_score", "functional_id_generation_required"
) VALUES
${rows.join(",\n")};
`;
}

/**
 * Render an empty-but-valid sample-data SQL file per Register. Real seed data
 * generation lands in a future iteration; for v0.2 we just preserve the
 * file's existence so the db-seed image's discovery loop finds something.
 */
export function renderEmptySampleDataSql(register: RegisterSpec): string {
  return `-- Generated by G2P Advisor — Phase 2 build.
-- Sample-data INSERTs for the ${register.display_name} register go here.
-- Empty in v0.2; populated by the codegen pass when synthetic-data
-- generation lands.
`;
}

export const BLANK_INIT_PY = `# Intentionally empty — the upstream Farmer Registry's ${"score_compute"} and
# ${"ingestion_pipeline"} subpackages are Farmer-specific scaffolding. The build keeps
# the package shape so existing core imports continue to resolve, but the
# bodies are blanked for the customised registry.
`;

/**
 * Render `register_domain/models/__init__.py` — re-exports every per-Register
 * model class. Generated deterministically from the Register list (the LLM
 * generates one Register at a time and can't write a correct barrel itself).
 */
export function renderModelsBarrel(registers: RegisterSpec[]): string {
  const lines = ["# Generated by G2P Advisor — Phase 2 build.", ""];
  for (const r of registers) {
    lines.push(
      `from .${r.mnemonic.replace(/-/g, "_")} import (`,
      `    G2PRegister${r.pascal},`,
      `    G2PRegisterHistory${r.pascal},`,
      `    G2PIntakeForm${r.pascal},`,
      `)`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** Render `register_domain/schemas/__init__.py` — re-exports every schema bundle. */
export function renderSchemasBarrel(registers: RegisterSpec[]): string {
  const lines = ["# Generated by G2P Advisor — Phase 2 build.", ""];
  for (const r of registers) {
    lines.push(
      `from .${r.mnemonic.replace(/-/g, "_")} import (`,
      `    G2P${r.pascal}Schema,`,
      `    G2P${r.pascal}RegisterSchema,`,
      `    G2P${r.pascal}IntakeFormSchema,`,
      `)`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** Render `register_domain/services/__init__.py` — re-exports every domain service. */
export function renderServicesBarrel(registers: RegisterSpec[]): string {
  const lines = ["# Generated by G2P Advisor — Phase 2 build.", ""];
  for (const r of registers) {
    lines.push(
      `from .${r.mnemonic.replace(/-/g, "_")} import G2PRegisterDomainService${r.pascal}`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Render `register_domain/factory/__init__.py` — the factory that maps register
 * mnemonics to their domain-service classes.
 */
export function renderFactoryInit(registers: RegisterSpec[]): string {
  const importLine = registers
    .map((r) => `G2PRegisterDomainService${r.pascal}`)
    .join(",\n    ");
  const mappingEntries = registers
    .map((r) => `        ${JSON.stringify(r.mnemonic)}: G2PRegisterDomainService${r.pascal},`)
    .join("\n");
  return `# Generated by G2P Advisor — Phase 2 build.

from openg2p_fastapi_common.service import BaseService
from ..services import (
    ${importLine},
)


class G2PRegisterDomainFactory(BaseService):
    def __init__(self):
        super().__init__()

    def get_domain_service(self, mnemonic: str):
        mapping = {
${mappingEntries}
        }
        cls = mapping.get((mnemonic or "").lower())
        return cls() if cls else None
`;
}

/** Normalise validated Phase 2 inputs into the per-Register specs the
 *  prompt and templates consume. */
export function buildRegisterSpecs(inputs: ValidatedBuildInputs): RegisterSpec[] {
  const out: RegisterSpec[] = [];
  for (const [displayName, mnemonic] of Object.entries(inputs.register_mnemonics)) {
    const cols = inputs.register_columns[displayName] ?? [];
    const constraints = inputs.attribute_constraints[displayName] ?? {};
    const pascal = toPascal(mnemonic);
    const spec: RegisterSpec = {
      mnemonic,
      pascal,
      table_plural: pluralise(mnemonic.replace(/-/g, "_")),
      display_name: displayName,
      is_person_like: cols.some((c) => /\b(person|name|first_name|last_name|individual)\b/i.test(c.column_name)),
      has_geo_columns: cols.some((c) => /\b(address|district|region|village|gps|lat|lng|geo)\b/i.test(c.column_name)),
      columns: cols.map((c) => {
        const constraint = constraints[c.column_name] ?? { nullable: true, default: null };
        return {
          name: c.column_name,
          sql_type: sqlAlchemyTypeFor(c.type),
          python_type: pythonTypeFor(c.type),
          nullable: constraint.nullable !== false,
          default: constraint.default == null ? null : String(constraint.default),
        };
      }),
    };
    out.push(spec);
  }
  return out;
}

function toPascal(mnemonic: string): string {
  return mnemonic
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((s) => s[0].toUpperCase() + s.slice(1).toLowerCase())
    .join("");
}

/**
 * Title-cased human-readable name derived from a mnemonic.
 * "health-worker" → "Health Worker", "national-social" → "National Social".
 * Used in prose substitutions and template-generated READMEs / Helm chart
 * descriptions where the raw mnemonic would read awkwardly.
 */
export function toDisplayName(mnemonic: string): string {
  return mnemonic
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((s) => s[0].toUpperCase() + s.slice(1).toLowerCase())
    .join(" ");
}

/**
 * Docker image NAME (the last segment of an image reference) for a service.
 * Format: `<org>-<mnemonic>-<service>` — namespaced by the implementing
 * organisation (e.g. `doh-health-worker-staff-portal-api`) so the artefacts
 * read as "this org's customised registry" rather than "OpenG2P's generic
 * stack".
 *
 * Full image reference is constructed by callers as
 *   <registry-host>/<project-path>/<imageName>:<tag>
 */
export function imageName(orgMnemonic: string, registryMnemonic: string, service: string): string {
  return `${orgMnemonic}-${registryMnemonic}-${service}`;
}

/** Helm wrapper-chart name. Same `<org>-<mnemonic>-registry` convention. */
export function helmChartName(orgMnemonic: string, registryMnemonic: string): string {
  return `${orgMnemonic}-${registryMnemonic}-registry`;
}

function pluralise(stem: string): string {
  if (/[sxz]$/.test(stem) || /(ch|sh)$/.test(stem)) return stem + "es";
  if (/[^aeiou]y$/.test(stem)) return stem.slice(0, -1) + "ies";
  return stem + "s";
}

function sqlAlchemyTypeFor(t: string): string {
  const k = t.toLowerCase();
  if (/(varchar|text|str|char)/.test(k)) return "String";
  if (/(int|serial|bigint)/.test(k)) return "Integer";
  if (/(bool)/.test(k)) return "Boolean";
  if (/(date)/.test(k) && !/(datetime|timestamp)/.test(k)) return "Date";
  if (/(datetime|timestamp)/.test(k)) return "DateTime";
  if (/(numeric|decimal|float|double)/.test(k)) return "Float";
  if (/(json|jsonb)/.test(k)) return "JSON";
  return "String";
}

function pythonTypeFor(t: string): string {
  const k = t.toLowerCase();
  if (/(varchar|text|str|char)/.test(k)) return "str";
  if (/(int|serial|bigint)/.test(k)) return "int";
  if (/(bool)/.test(k)) return "bool";
  if (/(date)/.test(k) && !/(datetime|timestamp)/.test(k)) return "date";
  if (/(datetime|timestamp)/.test(k)) return "datetime";
  if (/(numeric|decimal|float|double)/.test(k)) return "float";
  if (/(json|jsonb)/.test(k)) return "dict";
  return "str";
}

function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}
