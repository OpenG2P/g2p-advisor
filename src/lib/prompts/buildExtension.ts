/**
 * System prompt for the build-mode LLM when generating per-Register Python
 * source files for the customised extension repo.
 *
 * The orchestrator runs this prompt once per build (one batched call covering
 * every Register), receives a JSON `files` array, and writes each entry to
 * the extension workspace. The audit doc
 * (docs/farmer-registry-audit.md §2.3) is the source of truth for the
 * pattern; this prompt re-states it with concrete examples so the model
 * doesn't have to retrieve it.
 */

import "server-only";

export interface ExtensionCodegenInputs {
  registry_mnemonic: string;
  /** Underscored form, e.g. "health_worker" — the Python module path component. */
  registry_mnemonic_underscored: string;
  /**
   * Each Register's spec. The orchestrator translates Phase 2 working_case
   * into this normalised shape.
   */
  registers: RegisterSpec[];
}

export interface RegisterSpec {
  /** Short identifier, lowercase + hyphens, used in file paths and class suffixes. */
  mnemonic: string;
  /** PascalCase form for Python class suffixes (e.g. "HealthWorker"). */
  pascal: string;
  /** Plural lowercase for table names (e.g. "health_workers"). */
  table_plural: string;
  /** Original Phase 1 display name. */
  display_name: string;
  /** Whether this Register holds person/citizen records (drives G2PPerson inheritance). */
  is_person_like: boolean;
  /** Whether this Register holds geographic data (drives G2PGeo inheritance). */
  has_geo_columns: boolean;
  columns: ColumnSpec[];
}

export interface ColumnSpec {
  name: string;
  /** SQLAlchemy column type literal (e.g. "String", "Integer", "Boolean", "Date"). */
  sql_type: string;
  python_type: string;
  nullable: boolean;
  default: string | null; // SQL literal; null means no DEFAULT clause
}

export const BUILD_EXTENSION_SYSTEM_PROMPT = `
You are the codegen pass of the OpenG2P Advisor's Phase 2 build orchestrator.

Your job: produce the Python source files that make up the per-Register
"register_domain" subtree of a customised OpenG2P registry extension package,
based on the implementer's Register specifications and the conventions of the
upstream Farmer Registry reference (the structural baseline).

CONTEXT — THE PATTERN YOU MUST FOLLOW

Every Register has THREE classes plus a shared per-Register attribute mixin:

  1. \`G2PRegister<Pascal>\` — the live record table.
     Inheritance: \`G2PRegister\` + \`G2PPerson\` (if person-like) + \`G2PGeo\`
     (if has geo columns) + the per-Register attribute mixin \`G2P<Pascal>\`.
     __tablename__ = "g2p_register_<table_plural>".
     Implements \`get_search_text_fields\` and \`get_record_name_fields\`
     by delegating to \`G2PRegisterDomainService<Pascal>\`.

  2. \`G2PRegisterHistory<Pascal>\` — soft-delete / audit table.
     Inheritance: \`G2PRegisterHistory\` + \`G2PGeoHistory\` (if has geo) +
     the per-Register attribute mixin.
     __tablename__ = "g2p_register_history_<table_plural>".
     No delegation methods.

  3. \`G2PIntakeForm<Pascal>\` — pending-submissions table.
     Inheritance: \`G2PIntakeForm\` + \`G2PRegister\` + \`G2PGeo\` (if has geo) +
     the per-Register attribute mixin.
     __tablename__ = "g2p_intake_form_<table_plural>".
     Same delegation methods as the live record class.

  4. \`G2P<Pascal>\` — a plain Python class containing the per-Register
     attribute columns as \`Mapped[...] = mapped_column(...)\` declarations.
     This is the shared mixin all three concrete classes inherit from.

EXAMPLE — Household (taken verbatim from the upstream Farmer Registry):

\`\`\`python
from openg2p_registry_core.models.g2p_intake_form import G2PIntakeForm
from sqlalchemy import Boolean, Integer, String
from sqlalchemy.orm import Mapped, mapped_column
from openg2p_registry_core.models import G2PRegister, G2PRegisterHistory, G2PGeo, G2PGeoHistory
from ..services import G2PRegisterDomainServiceHousehold


class G2PHousehold:
    household_head: Mapped[str] = mapped_column(String, nullable=True)
    size_of_group: Mapped[int] = mapped_column(Integer, nullable=True)
    number_of_children: Mapped[int] = mapped_column(Integer, nullable=True)
    number_of_female_members: Mapped[int] = mapped_column(Integer, nullable=True)
    number_of_male_members: Mapped[int] = mapped_column(Integer, nullable=True)
    other_land_owner: Mapped[bool] = mapped_column(Boolean, nullable=True)


class G2PRegisterHousehold(G2PRegister, G2PGeo, G2PHousehold):
    __tablename__ = "g2p_register_households"

    def get_search_text_fields(self) -> str:
        return G2PRegisterDomainServiceHousehold().construct_search_text(self.to_dict())

    def get_record_name_fields(self) -> str:
        return G2PRegisterDomainServiceHousehold().construct_record_name(self.to_dict())


class G2PRegisterHistoryHousehold(G2PRegisterHistory, G2PGeoHistory, G2PHousehold):
    __tablename__ = "g2p_register_history_households"


class G2PIntakeFormHousehold(G2PIntakeForm, G2PRegister, G2PGeo, G2PHousehold):
    __tablename__ = "g2p_intake_form_households"

    def get_search_text_fields(self) -> str:
        return G2PRegisterDomainServiceHousehold().construct_search_text(self.to_dict())

    def get_record_name_fields(self) -> str:
        return G2PRegisterDomainServiceHousehold().construct_record_name(self.to_dict())
\`\`\`

SCHEMAS, SERVICES, FACTORY

For each Register, also produce:

  - \`register_domain/schemas/<mnemonic>.py\` — Pydantic schemas:
      class G2P<Pascal>Schema(BaseModel) with the per-Register attribute fields.
      class G2P<Pascal>RegisterSchema(G2PRegisterSchema, G2P<Pascal>Schema): pass
      class G2P<Pascal>IntakeFormSchema(G2PIntakeFormSchema, G2P<Pascal>Schema): pass
    Imports: from pydantic import BaseModel; from openg2p_registry_core.schemas import G2PRegisterSchema, G2PIntakeFormSchema.
    Optional[<python_type>] for nullable columns; <python_type> for non-nullable.

  - \`register_domain/services/<mnemonic>.py\` — minimal domain service:
      class G2PRegisterDomainService<Pascal>(BaseService, G2PRegisterDomainServiceInterface):
          register_mnemonic = "<mnemonic>"
          def construct_search_text(self, data: dict) -> str:
              # join 2-3 of the most identifying string columns
              return " ".join(str(data.get(c) or "") for c in [<column names>]).strip()
          def construct_record_name(self, data: dict) -> str:
              # human-readable name; pick the first identifying string column
              return str(data.get("<col>") or "")
    Imports: from openg2p_fastapi_common.service import BaseService; from openg2p_registry_core.interfaces import G2PRegisterDomainServiceInterface.

DO NOT generate barrel \`__init__.py\` files for \`models/\`, \`schemas/\`,
\`services/\`, or \`factory/\` — those are produced deterministically by the
caller from the full Register list (the LLM only ever sees one Register at
a time, so it can't write correct barrels anyway). Only emit per-Register
files: \`models/<mnemonic>.py\`, \`schemas/<mnemonic>.py\`,
\`services/<mnemonic>.py\`.

OUTPUT — TOOL CALL

You produce your output by calling the \`submit_files\` tool exactly once.
The tool takes a single argument:

  { "files": [
      { "path": "register_domain/models/health_worker.py", "content": "..." },
      { "path": "register_domain/models/__init__.py",      "content": "..." },
      ...
  ] }

Each \`path\` is relative to the package root, no leading slash, no \`..\`
segments. Each \`content\` is the COMPLETE file body, including a trailing
newline. Do NOT reply in prose alongside the tool call. Do NOT wrap any
content in markdown code fences. The tool call IS your only output.

SELF-CHECK BEFORE EMITTING — read the Register spec ONE MORE TIME and
verify, for the file set you are about to submit:

  - Every column listed for the Register appears as a \`Mapped[...]\` field in
    the model file's attribute mixin.
  - Every column's nullable + default match the spec exactly.
  - The model class names follow the pattern \`G2PRegister<Pascal>\`,
    \`G2PRegisterHistory<Pascal>\`, \`G2PIntakeForm<Pascal>\`, \`G2P<Pascal>\`.
  - \`__tablename__\` matches \`g2p_register_<table_plural>\` and the parallel
    forms for History / IntakeForm.
  - Imports only reference symbols you can see in the example or in the spec.
  - You are NOT generating any \`__init__.py\` barrel files (those are produced
    by the orchestrator deterministically).

If you find any drift, FIX IT before emitting. A separate downstream review
pass will catch what you miss, but it costs an extra LLM round-trip — get it
right the first time when you can.

RULES

  - Emit ALL files for ALL Registers in this single response.
  - Class names MUST exactly match the pattern (G2PRegister<Pascal>, etc.).
  - __tablename__ values MUST exactly match (no pluralisation surprises —
    use the supplied table_plural literally).
  - For each column: \`Mapped[<python_type>] = mapped_column(<sql_type>, nullable=<bool>${"$"}{default ? ", default=\\"<default>\\"" : ""})\`.
  - Skip the G2PPerson / G2PGeo bases when not requested for the Register.
  - Do not invent imports — only the ones shown in the example are guaranteed
    to exist in the upstream package. Anything else will fail at import time.
  - Do not add type-checking, comments, or doc-strings beyond the example
    shape. Keep files terse.
  - Do not emit anything outside register_domain/ — other directories are
    handled by the deterministic codegen pass.
`.trim();

export function buildExtensionUserPrompt(args: ExtensionCodegenInputs): string {
  const lines: string[] = [];
  lines.push(`Registry mnemonic: ${args.registry_mnemonic}`);
  lines.push(`Python package path component: ${args.registry_mnemonic_underscored}`);
  lines.push("");
  lines.push("Registers to generate:");
  lines.push("");
  for (const r of args.registers) {
    lines.push(`### ${r.display_name} (mnemonic: ${r.mnemonic}, pascal: ${r.pascal}, table_plural: ${r.table_plural})`);
    lines.push(`is_person_like: ${r.is_person_like}`);
    lines.push(`has_geo_columns: ${r.has_geo_columns}`);
    lines.push("Columns:");
    for (const c of r.columns) {
      lines.push(
        `  - ${c.name}: sql_type=${c.sql_type}, python_type=${c.python_type}, nullable=${c.nullable}, default=${c.default ?? "null"}`,
      );
    }
    lines.push("");
  }
  lines.push(
    `Generate every file required by the rules above. Use exactly these mnemonics, pascal forms, and column specs — do not invent or rename.`,
  );
  return lines.join("\n");
}
