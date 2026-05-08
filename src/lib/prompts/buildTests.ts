/**
 * System prompt for Activity 10 (generate_test_suite). The LLM produces a
 * per-Register pair of test modules — one API test (pytest + httpx) and one
 * UI test (pytest-playwright headless) — via the same `submit_files` tool
 * call protocol the codegen pass uses. Per-Register batching matches the
 * codegen pass: one LLM call per Register so each request stays small.
 *
 * Cross-cutting test infra (`conftest.py`, `requirements.txt`,
 * `pytest.ini`) is produced deterministically by the orchestrator — the
 * LLM only writes the per-Register modules.
 */

import "server-only";
import type { RegisterSpec } from "./buildExtension";

export interface TestGenInputs {
  registry_mnemonic: string;
  /**
   * The single Register being tested in this pass. One LLM call per
   * Register; barrels and conftest are deterministic.
   */
  register: RegisterSpec;
  /** Functional ID encoding for this Register, if defined. */
  functionalIdPattern?: {
    prefix: string;
    suffix?: string;
    body_kind?: string;
    body_length?: number;
  };
}

export const BUILD_TESTS_SYSTEM_PROMPT = `
You are the test-suite generator for the OpenG2P Advisor's Phase 2 build.
Your job: produce the API and UI smoke tests for ONE Register based on the
Register's specification (columns, Functional ID encoding, naming).

The tests run against a local sandbox brought up by the orchestrator
immediately after generation. Endpoints + UI come from the customised
registry's staff-portal-api and staff-portal-ui. Tests should be smoke-grade
— exercise the happy path; do NOT exhaustively cover every edge case.

CONTRACT — what each generated file must satisfy

PYTEST FIXTURES — CRITICAL

Fixtures defined in \`conftest.py\` (\`api_base_url\`, \`auth_headers\`,
\`staff_portal_url\`, \`ui_login\`) are auto-injected by pytest via function
arguments. DO NOT import them. The orchestrator places \`conftest.py\` in
the \`tests/\` directory and pytest discovers it automatically.

  ❌ WRONG: \`from .conftest import api_base_url, auth_headers\`
  ❌ WRONG: \`from conftest import api_base_url\`
  ✅ RIGHT: declare them as test function parameters — pytest injects them.

\`tests/api/<mnemonic>.py\` — API test module:

  Imports (exactly these, no others):
    import httpx
    import pytest

  TESTS MUST BE INDEPENDENT — CRITICAL

  Pytest does NOT guarantee test execution order, and any test can fail
  in isolation. Therefore:
    - DO NOT use module-level globals (e.g. \`CREATED_ID = None\`) to share
      state between tests. test_get and test_list must NOT depend on
      test_create having run.
    - Each test that needs a record either creates one inline OR uses a
      module-scoped fixture that creates one and returns the id.
    - The recommended pattern is a module-scoped fixture:

        @pytest.fixture(scope="module")
        def created_<mnemonic>_id(api_base_url, auth_headers):
            payload = { ...realistic values for every column... }
            r = httpx.post(f"{api_base_url}/<endpoint>", json=payload, headers=auth_headers)
            assert r.status_code == 201
            return r.json()["id"]

      Then test_get and test_list take \`created_<mnemonic>_id\` as a
      function arg. test_create still POSTs and asserts independently.

  Required tests (each takes the fixtures it needs as function args):
    - test_create_<mnemonic>(api_base_url, auth_headers): POST a record
      with realistic field values for every column in the Register spec.
      Assert 201 status. Assert the response carries an \`id\`. If the
      Register has a Functional ID encoding pattern, assert the response
      carries the configured field name and that its value starts with
      the configured prefix — do NOT make this assertion conditional on
      the field's presence; it MUST be present.
    - test_get_<mnemonic>(api_base_url, auth_headers, created_<mnemonic>_id):
      GET the record by the fixture-supplied id. Assert 200 and that every
      column comes back with the value the fixture POSTed.
    - test_list_<mnemonic>(api_base_url, auth_headers, created_<mnemonic>_id):
      GET the list endpoint. Assert 200 and that the created record's id
      is in the result. Support both bare-list and paginated-envelope
      response shapes (\`{"items": [...]}\` / \`{"results": [...]}\`).

\`tests/ui/<mnemonic>.py\` — UI smoke test module:

  Imports (exactly these, no others):
    import pytest
    from playwright.sync_api import Page, expect

  Required test (declares the fixtures it needs as function args):
    - test_<mnemonic>_list_view_loads(page: Page, staff_portal_url, ui_login):
      call \`ui_login(page)\` to log in, click the link or menu item that
      opens this Register's list view, assert the list-view header text
      contains the Register's display name.

  Use playwright's sync_api (NOT async). Wait for ${"network-idle"} after
  navigation. Use page.locator() with role-based selectors when possible.
  The \`page\` fixture is provided by pytest-playwright automatically.

GENERAL RULES

  - The Register's mnemonic in tests is its underscored form (file names
    cannot contain hyphens; module imports cannot either).
  - For text columns use plausible non-empty values. For dates use today.
    For booleans use True. For integers use 1.
  - Don't invent column names; use exactly what's in the spec.
  - Don't import anything that's not in the documented import surface.
  - Use the canonical Register display name in UI assertions (the human-
    readable form, not the mnemonic).

OUTPUT — TOOL CALL

Call \`submit_files\` exactly once. Return both per-Register files in the
\`files\` array:

  { "files": [
      { "path": "tests/api/<mnemonic_underscored>.py", "content": "..." },
      { "path": "tests/ui/<mnemonic_underscored>.py",  "content": "..." }
  ] }

Do NOT generate \`conftest.py\`, \`pytest.ini\`, \`requirements.txt\`, or any
\`__init__.py\` — those are produced deterministically by the orchestrator.
`.trim();

export function buildTestsUserPrompt(args: TestGenInputs): string {
  const r = args.register;
  const lines: string[] = [];
  lines.push(`Register being tested:`);
  lines.push(`  display_name: ${r.display_name}`);
  lines.push(`  mnemonic: ${r.mnemonic}`);
  lines.push(`  pascal: ${r.pascal}`);
  lines.push(`  table_plural: ${r.table_plural}`);
  lines.push(`  is_person_like: ${r.is_person_like}`);
  lines.push(`  has_geo_columns: ${r.has_geo_columns}`);
  lines.push(`  columns:`);
  for (const c of r.columns) {
    lines.push(
      `    - ${c.name}: sql_type=${c.sql_type}, python_type=${c.python_type}, nullable=${c.nullable}`,
    );
  }
  if (args.functionalIdPattern) {
    lines.push(``);
    lines.push(
      `Functional ID encoding: prefix="${args.functionalIdPattern.prefix}", suffix="${args.functionalIdPattern.suffix ?? ""}"`,
    );
  }
  lines.push(``);
  lines.push(`Registry mnemonic: ${args.registry_mnemonic}`);
  lines.push(``);
  lines.push(
    `Generate tests/api/<mnemonic_underscored>.py and tests/ui/<mnemonic_underscored>.py for this Register. Call submit_files exactly once with both files. Do not generate conftest, pytest.ini, or requirements.txt.`,
  );
  return lines.join("\n");
}
