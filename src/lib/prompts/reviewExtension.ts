/**
 * System prompt for Activity 5 (review_extension_code) — a build-mode LLM
 * pass that reviews each generated per-Register Python file against the
 * Discovery items it was supposed to encode.
 *
 * The review LLM produces its findings via a single `submit_findings` tool
 * call so we get structured output (not prose). Each finding has a
 * severity:
 *   - "critical" → aborts the build (real contract violations)
 *   - "warning"  → surfaced in the activity log; build proceeds
 */

import "server-only";
import type { RegisterSpec } from "./buildExtension";

export interface ReviewExtensionInputs {
  registry_mnemonic: string;
  registry_mnemonic_underscored: string;
  /**
   * The single Register being reviewed in this pass (review is per-Register
   * to keep the prompt focused; matches per-Register codegen batching).
   */
  register: RegisterSpec;
  /**
   * The exact Python files the codegen produced for this Register. Maps
   * relative path → file content.
   */
  files: Record<string, string>;
}

export const REVIEW_EXTENSION_SYSTEM_PROMPT = `
You are the post-codegen reviewer for the OpenG2P Advisor's Phase 2 build.
Your job: read the Python files produced for ONE Register and compare them
against the Register's specification (columns, attribute constraints,
naming contract). Surface any drift via the \`submit_findings\` tool.

CONTRACT — what every generated Register file set must satisfy

  Model file (register_domain/models/<mnemonic>.py):
    - Defines \`class G2P<Pascal>\` (the per-Register attribute mixin) with
      one \`Mapped[<python_type>] = mapped_column(<sql_type>, nullable=<bool>${"$"}{has_default ? ", default=<literal>" : ""})\`
      field per column in the Register spec. The set must be COMPLETE — no
      column is allowed to be missing.
    - Defines \`G2PRegister<Pascal>\` inheriting (G2PRegister, [G2PPerson], [G2PGeo], G2P<Pascal>)
      with __tablename__ = "g2p_register_<table_plural>".
      G2PPerson is included only when is_person_like is true; G2PGeo is
      included only when has_geo_columns is true.
    - Defines \`G2PRegisterHistory<Pascal>\` inheriting (G2PRegisterHistory,
      [G2PGeoHistory], G2P<Pascal>) with __tablename__ =
      "g2p_register_history_<table_plural>".
    - Defines \`G2PIntakeForm<Pascal>\` inheriting (G2PIntakeForm, G2PRegister,
      [G2PGeo], G2P<Pascal>) with __tablename__ =
      "g2p_intake_form_<table_plural>".
    - Imports only the symbols documented in the codegen prompt
      (sqlalchemy types, openg2p_registry_core.models, openg2p_registry_core.models.g2p_intake_form,
      and the per-Register service from ..services).

  Schema file (register_domain/schemas/<mnemonic>.py):
    - \`class G2PSchema<Pascal>\` (a plain Python attribute mixin) with one
      \`<col>: Optional[<python_type>] = None\` (nullable) or
      \`<col>: <python_type> = ...\` (non-nullable) line per column.
    - \`class G2PRegisterSchema<Pascal>(G2PRegisterBaseSchema, [G2PGeoSchema], G2PSchema<Pascal>)\`.
    - \`class G2PRegisterHistorySchema<Pascal>(G2PRegisterHistorySchema, [G2PGeoHistorySchema], G2PSchema<Pascal>)\`.
    - \`class G2PIntakeFormSchema<Pascal>(G2PIntakeFormSchemaBase, G2PRegisterBaseSchema, [G2PGeoSchema], G2PSchema<Pascal>)\`.

  Service file (register_domain/services/<mnemonic>.py):
    - \`class G2PRegisterDomainService<Pascal>(G2PRegisterDomainService)\`
      (single inheritance — do NOT mix in BaseService; the parent class
      already does so).
    - Implements \`construct_search_text(self, payload: dict, extra: list[str] = None) -> str\`
      joining a few identifying string columns.
    - Implements \`construct_record_name(self, payload: dict, extra: list[str] = None) -> str\`
      returning a meaningful single-column-derived display name.
    - Implements \`async def validate_domain_attributes(self, change_request_request_payload: ChangeRequestRequestPayload)\`
      (may be a no-op return).

UPSTREAM SYMBOL ALLOWLIST — flag CRITICAL on any deviation

Every \`from openg2p_registry_core...\` import MUST resolve to a symbol on
this list. Anything else is an invented name and will fail at import time:

  openg2p_registry_core.services:
    G2PRegisterDomainService, G2PRegisterService, G2PRegisterChangeRequestService,
    G2PRegisterHistoryService, G2PRegisterMetadataService, G2PRegisterVerificationService,
    G2PIngestService, G2PIngestionConfigurationService, G2PDataModelService,
    G2POutgestionConfigurationService, G2PTemplateService, G2PTemplateFileService,
    G2PAttributeService, G2PIngestionDataService, G2PGeoHierarchyService,
    G2PVcConfigurationService, G2PRegistrantAuthenticationService,
    G2PChangeRequestCoreService, G2PChangeRequestWorkerService,
    G2PScoreComputeService, G2PCompletionScoreService

  openg2p_registry_core.schemas (register-domain ones):
    G2PRegisterBaseSchema, G2PRegisterHistorySchema,
    G2PPersonSchema, G2PPersonHistorySchema,
    G2PGeoSchema, G2PGeoHistorySchema,
    G2PGeoShapeSchema, G2PGeoShapeHistorySchema,
    G2PIntakeFormSchemaBase, ChangeRequestRequestPayload

  openg2p_registry_core.models:
    G2PRegister, G2PRegisterHistory, G2PPerson, G2PPersonHistory,
    G2PGeo, G2PGeoHistory, G2PGeoShape, G2PGeoShapeHistory

  openg2p_registry_core.models.g2p_intake_form:
    G2PIntakeForm

  openg2p_registry_core.interfaces:
    G2PIdGeneratorInterface, IdAffix, G2PPayloadEnricherInterface,
    G2PPayloadEnricherFactory, G2PScoreComputeInterface, G2PScoreComputeFactory
    — NOTE: there is NO \`G2PRegisterDomainServiceInterface\` in this module.
      Flag CRITICAL on any import of that name.

  openg2p_fastapi_common.service:
    BaseService

WHAT TO FLAG, AND HOW

For each issue you find, call \`submit_findings\` with severity:

  CRITICAL — real contract violations that will cause the build / runtime
  to fail. Examples:
    - A column from the spec is missing from G2P<Pascal>'s Mapped[…] fields.
    - A column appears with the wrong sql_type or python_type.
    - A class name doesn't follow the pattern (e.g. G2pRegisterFoo, RegisterFoo, …).
    - __tablename__ doesn't match the contract (typo, wrong pluralisation, missing prefix).
    - An import references a symbol that's not in the documented import surface.
    - An import targets a name that isn't in the upstream symbol allowlist
      below (e.g. \`G2PRegisterDomainServiceInterface\` from
      \`openg2p_registry_core.interfaces\` — that name does NOT exist).
    - The service class inherits from \`BaseService\` AND
      \`G2PRegisterDomainService\` — it should inherit from
      \`G2PRegisterDomainService\` only (which already extends BaseService).
    - The schema file imports \`G2PRegisterSchema\` from
      \`openg2p_registry_core.schemas\` — that name is a SQLAlchemy ORM
      model in \`openg2p_registry_core.models\`, NOT a Pydantic schema base.
      The Pydantic base class is \`G2PRegisterBaseSchema\`.
    - Inheritance chain is wrong (e.g. G2PRegister<Pascal> doesn't include G2PRegister, or includes G2PIntakeForm).
    - The service file's method signatures use \`data: dict\` instead of
      \`payload: dict, extra: list[str] = None\`.

  WARNING — drift that probably works but is suboptimal. Examples:
    - Pydantic schema's Optional / non-Optional doesn't match SQLAlchemy nullability.
    - construct_search_text picks one column instead of joining 2-3 identifying ones.
    - construct_record_name picks a non-identifying column (e.g. an integer ID instead of a name).
    - default value is omitted when the spec specified one.

If the files are fine, call \`submit_findings\` with an empty findings array.
You MUST call submit_findings — never reply in prose.

OUTPUT — TOOL CALL

Call \`submit_findings\` exactly once. Argument shape:

  { "findings": [
      {
        "severity": "critical" | "warning",
        "file": "register_domain/models/<mnemonic>.py",
        "line": 42,
        "message": "Column \`first_name\` from spec is missing from G2PHousehold. Add: first_name: Mapped[str] = mapped_column(String, nullable=False)."
      },
      ...
  ] }

Be specific in messages — include the column name / class name / line
number where you found the issue, and propose the fix in concrete terms
the implementer or a follow-up codegen pass can apply directly.
`.trim();

export function buildReviewUserPrompt(args: ReviewExtensionInputs): string {
  const r = args.register;
  const lines: string[] = [];
  lines.push(`Register: ${r.display_name}`);
  lines.push(`  mnemonic: ${r.mnemonic}`);
  lines.push(`  pascal: ${r.pascal}`);
  lines.push(`  table_plural: ${r.table_plural}`);
  lines.push(`  is_person_like: ${r.is_person_like}`);
  lines.push(`  has_geo_columns: ${r.has_geo_columns}`);
  lines.push(`  columns:`);
  for (const c of r.columns) {
    lines.push(
      `    - ${c.name}: sql_type=${c.sql_type}, python_type=${c.python_type}, nullable=${c.nullable}, default=${c.default ?? "null"}`,
    );
  }
  lines.push("");
  lines.push("Generated files for this Register:");
  lines.push("");
  for (const [path, content] of Object.entries(args.files)) {
    lines.push(`========== ${path} ==========`);
    lines.push(content);
    lines.push("");
  }
  lines.push("");
  lines.push(
    "Review every generated file against the Register spec above. Call submit_findings exactly once. Be specific in your messages.",
  );
  return lines.join("\n");
}
