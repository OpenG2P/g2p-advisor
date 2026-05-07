# Farmer Registry — codegen substitution surface

**Source repo:** `https://github.com/OpenG2P/farmer-registry` (cloned locally at `/Users/puneet/Documents/OpenG2P/repos/farmer-registry` for inspection).

This document is the **codegen contract** the Phase 2 build orchestrator works against. It enumerates what gets copied verbatim, what gets renamed, and what gets regenerated, so the orchestrator code (which substitutes `farmer` → `<registry_mnemonic>` and replaces the Register set) can be written deterministically.

The audit is taken at HEAD of `develop` as of 2026-05-07. Re-verify when bumping the pinned reference SHA.

---

## 1. Top-level repo shape

```
farmer-registry/
├── LICENSE
├── README.md
├── farmer-extension/                 ← Python package — extension code
├── docker/                           ← Docker build descriptors
├── helm/openg2p-farmer-registry/     ← Wrapper Helm chart
└── .github/workflows/                ← CI: build + push images, publish chart
```

105 files total. 50 of them mention `farmer` in some form (text grep). No tests directory anywhere — the Phase 2 generated test suite has no upstream template to mirror; it is built from advisor templates parameterised by `register_mnemonics`.

---

## 2. Extension package — `farmer-extension/`

The extension is a Hatch-built Python package. Its installed import name **differs from its source directory name** by design — the build orchestrator must apply both substitutions consistently.

### 2.1 pyproject.toml — substitution targets

| Field | Value in Farmer Registry | Substitution |
|---|---|---|
| `[project] name` | `openg2p-registry-farmer-extension` | `openg2p-registry-<mnemonic>-extension` |
| `[project] description` | `OpenG2P Registry Farmer Extension` | `OpenG2P Registry <Display Name> Extension` |
| `[tool.hatch.version] path` | `src/openg2p_registry_farmer_extension/__init__.py` | path with renamed dir |
| `[tool.hatch.build.targets.wheel.sources]` | `"src/openg2p_registry_farmer_extension" = "openg2p_registry_extensions"` | Source dir renamed to `openg2p_registry_<mnemonic_underscored>_extension`; **the import-name target stays `openg2p_registry_extensions`** — this name is the contract with the base `openg2p-registry-core` and must not change. |

> **Important asymmetry:** the on-disk package directory and the project name carry the mnemonic; the **installed import name** is always `openg2p_registry_extensions`. Do not rename the import target.

### 2.2 Source layout under `src/openg2p_registry_<mnemonic>_extension/`

```
src/openg2p_registry_farmer_extension/
├── __init__.py                       ← version literal lives here
├── app.py                            ← Initializer.migrate_database — registers all models
├── config.py
├── register_domain/
│   ├── __init__.py
│   ├── factory/                      ← G2PRegisterDomainFactory
│   ├── id_generator/                 ← G2PIdGeneratorService
│   ├── models/                       ← per-Register ORM model files
│   ├── schemas/                      ← Pydantic schemas
│   └── services/                     ← per-Register domain services
├── score_compute/                    ← Farmer-specific (poverty score). Keep as scaffold,
│   └── services/                       drop unless implementer's spec needs scoring.
├── ingestion_pipeline/               ← Farmer-specific enricher chain. Keep as scaffold.
│   └── enricher_services/
├── configurations/                   ← Seed SQL — see §2.5
└── sample_data/register-data/        ← Per-Register synthetic INSERTs
```

### 2.3 Models — multi-inheritance pattern

Each Register has **three classes** (Register, RegisterHistory, IntakeForm) plus a per-entity attribute mixin. Pattern (verified in `register_domain/models/household.py`):

```python
class G2PHousehold:
    # Per-entity attribute columns (Mapped[...] = mapped_column(...))
    household_head: Mapped[str] = mapped_column(String, nullable=True)
    ...

class G2PRegisterHousehold(G2PRegister, G2PGeo, G2PHousehold):
    __tablename__ = "g2p_register_households"
    def get_search_text_fields(self) -> str: ...
    def get_record_name_fields(self) -> str: ...

class G2PRegisterHistoryHousehold(G2PRegisterHistory, G2PGeoHistory, G2PHousehold):
    __tablename__ = "g2p_register_history_households"

class G2PIntakeFormHousehold(G2PIntakeForm, G2PRegister, G2PGeo, G2PHousehold):
    __tablename__ = "g2p_intake_form_households"
    def get_search_text_fields(self) -> str: ...
    def get_record_name_fields(self) -> str: ...
```

Key rules the codegen must honour:

* Class names: `G2PRegister<Entity>`, `G2PRegisterHistory<Entity>`, `G2PIntakeForm<Entity>` — with `<Entity>` in PascalCase from the register mnemonic.
* Table names: `g2p_register_<entities>` (plural lowercase), `g2p_register_history_<entities>`, `g2p_intake_form_<entities>`.
* Bases inherited depend on the entity nature:
  * Anything with location columns inherits `G2PGeo` (and `G2PGeoHistory` on the History class).
  * Person-like Registers inherit `G2PPerson` (e.g. `G2PRegisterFarmer(G2PRegister, G2PPerson, G2PGeo, G2PFarmer)` — verified via `app.py` imports).
  * Pure auxiliary tables (e.g. `Land`, `Crop`) skip person/geo bases.
* Attribute mixin (`G2PHousehold` above) holds per-entity columns generated from `register_columns` + `attribute_constraints`.
* `get_search_text_fields` and `get_record_name_fields` exist on `G2PRegister<Entity>` and `G2PIntakeForm<Entity>` (not History); they delegate to the matching `G2PRegisterDomainService<Entity>`.

Existing model files to be **replaced wholesale** (Farmer-specific): `farmer.py`, `household.py`, `household_member.py`, `land.py`, `crop.py`, `livestock.py`, `farm_inputs.py`, `membership_details.py`, `poverty_score.py`. Plus `enums.py` (Farmer-specific enums) — regenerate per implementer's enums.

### 2.4 ID generator — hard-coded prefixes

`register_domain/id_generator/g2p_id_generator_service.py` (verified):

```python
class G2PIdGeneratorService(BaseService, G2PIdGeneratorInterface):
    def generate_prefix_suffix(self, g2p_register, register_mnemonic: str) -> IdAffix:
        mnemonic = (register_mnemonic or "").lower()
        if mnemonic == "household":
            return IdAffix(prefix="HH-", suffix="")
        if mnemonic == "farmer":
            return IdAffix(prefix="FAR-", suffix="")
        return IdAffix(prefix="DEFAULT-", suffix="")
```

Codegen replaces this body with a per-mnemonic dispatch derived from `functional_id_encoding_pattern`:

```python
if mnemonic == "<register_mnemonic_1>":
    return IdAffix(prefix="<prefix>", suffix="<suffix>")
... (one branch per Register) ...
return IdAffix(prefix="DEFAULT-", suffix="")
```

The class name `G2PIdGeneratorService` and the `generate_prefix_suffix` signature stay unchanged — they are the contract with `openg2p-registry-core`'s `G2PIdGeneratorInterface`.

### 2.5 Configuration SQL seeds

```
configurations/
├── data-models/
│   └── data_models.sql
├── lookup-data/
│   ├── g2p_attributes.sql
│   └── g2p_attribute_values.sql
├── register-metadata/
│   ├── g2p_register_definitions.sql      ← REGISTER vs TABLE distinction lives here
│   ├── g2p_register_schemas.sql
│   ├── g2p_register_sections.sql
│   ├── g2p_register_ui_tabs.sql
│   ├── g2p_register_ui_tab_sections.sql
│   ├── g2p_intake_form_definitions.sql
│   ├── g2p_intake_form_ui_tabs.sql
│   └── g2p_intake_form_ui_tab_sections.sql
├── lookup-data/   (covered above)
├── registry-configurations/
│   ├── g2p_registry_configuration.sql
│   ├── g2p_input_mechanisms.sql
│   └── g2p_registry_vc_configurations.sql
├── registry-outbound-messages-templates/
│   └── outgoing_templates.sql
└── registry-inbound-message-rules/
    ├── incoming_templates.sql
    ├── incoming_model_key_paths.sql
    └── incoming_model_semantic_patterns.sql
```

`g2p_register_definitions.sql` is the most important: it carries the **REGISTER vs TABLE distinction** via the `master_register_id` column. Verified column shape:

```
register_id, register_mnemonic, register_subject, register_description,
master_register_id, register_rank, register_purpose,
program_id, program_mnemonic, register_icon, has_image,
dedup_is_enabled, dedup_threshold_score, functional_id_generation_required
```

For each implementer-defined Register/Table the orchestrator emits one INSERT row. Hierarchy: top-level Registers have `master_register_id = NULL`; supporting Tables point at their parent Register's `register_id`.

### 2.6 Sample data

Per-Register synthetic INSERTs at `sample_data/register-data/g2p_register_<entities>.sql`. Existing files to delete: `g2p_register_lands.sql`, `g2p_register_crops.sql`, `g2p_register_livestocks.sql`, etc. Codegen produces one file per generated Register.

### 2.7 `app.py` — Initializer wiring

`app.py` does two things the codegen must keep in sync:

1. **Imports** every model class at the top.
2. `Initializer.migrate_database` calls `await G2PRegister<Entity>.create_migrate()` (and the History/IntakeForm equivalents) **in dependency order** — parent Registers before their child Tables.

Both are regenerated wholesale from the implementer's `register_mnemonics` + `database_constraints` (foreign keys determine the migration order).

### 2.8 Score-compute and ingestion-pipeline subpackages

`score_compute/` and `ingestion_pipeline/` are Farmer-specific scaffolding (poverty score + farmer-data enricher chain). For v2.0 build, **keep the directories with their `__init__.py` only** — bodies blanked. Implementer-specific scoring or enrichment is out of scope; the package shape stays so the existing imports in core code continue to resolve.

---

## 3. Docker descriptors — `docker/`

```
docker/
├── staff-portal-api/   { Dockerfile, develop.txt }
├── partner-api/        { Dockerfile, develop.txt }
├── celery/             { Dockerfile, develop.txt, run_celery.py, README.md }
├── staff-portal-ui/    { Dockerfile, develop.txt }
├── db-seed/            { Dockerfile, entrypoint.sh }
├── local_deps/         { .gitignore — populated at build time by parse_service.py }
└── scripts/            { build.sh, parse_service.py, README.md, .env.example }
```

### 3.1 Five services, all pinned to `:develop`

| Service | Base image | Entry | `develop.txt` first-line tag |
|---|---|---|---|
| `staff-portal-api` | python:3.12.11-alpine3.22 | gunicorn | `openg2p/openg2p-farmer-registry-staff-portal-api:develop` |
| `partner-api` | python:3.12.11-alpine3.22 | gunicorn | `openg2p/openg2p-farmer-registry-partner-api:develop` |
| `celery` | python:3.12.11-alpine3.22 | celery worker | `openg2p/openg2p-farmer-registry-celery:develop` |
| `staff-portal-ui` | node:20-alpine | clones UI repo at build time | `openg2p/openg2p-farmer-registry-staff-portal-ui:develop` |
| `db-seed` | postgres:14-alpine | `entrypoint.sh` runs SQL files from `farmer-extension/.../configurations/` and `sample_data/` | (no develop.txt — built from the extension's SQL tree) |

### 3.2 `develop.txt` shape

The first line declares the **image tag** the build emits. Subsequent lines list pip dependencies for the Python services:

```
#!openg2p/openg2p-farmer-registry-staff-portal-api:develop

# Farmer extension — built from this repo's working tree
./farmer-extension

# Dependency libs (git URLs, optionally pinned by tag)
git://v1.1.6//https://github.com/openg2p/openg2p-fastapi-common#subdirectory=...
git://develop//https://github.com/openg2p/openg2p-iam-service#subdirectory=iam-core
git://develop//https://github.com/openg2p/openg2p-registry-gen2-core#subdirectory=...
```

Substitutions per service:

* First-line tag: `openg2p/openg2p-farmer-registry-<service>:develop` → `registry.gitlab.com/openg2p/g2p-advisor/<gitlab_user_handle>/<registry_mnemonic>-deployment/<service>:develop`.
* Local-path dep: `./farmer-extension` → `./<registry_mnemonic>-extension` (the extension repo lives in a sibling repo on GitLab, but is checked out into `local_deps/` by `parse_service.py` at build time).
* Other `git://...` URLs are stable upstream OpenG2P libs — keep verbatim.

### 3.3 Dockerfile — minimal substitutions

Verified for `staff-portal-api`: only `WORKDIR`, `RUN` (build deps), `ENV` (port + worker config), and the `CMD` line. Images are intentionally generic — they consume `develop.txt` via the build script. **No `farmer` literal appears in the Dockerfiles** — the substitution surface here is empty for the standard four backend services. The orchestrator copies them through.

### 3.4 Build scripts

`docker/scripts/build.sh` + `docker/scripts/parse_service.py` together turn a `develop.txt` spec into a `requirements.txt` placed alongside the Dockerfile, copy local deps into `local_deps/`, and run `docker build`. Used by the GitHub workflows on the upstream repo. The advisor's deployment repo replaces these workflows with `.gitlab-ci.yml` (see §5) but the scripts themselves are reused by CI.

---

## 4. Helm wrapper chart — `helm/openg2p-farmer-registry/`

```
helm/openg2p-farmer-registry/
├── Chart.yaml
├── values.yaml
├── questions.yaml      ← Rancher catalog-form schema
└── README.md
```

Wrapper-over-base pattern (verified in `Chart.yaml`):

```yaml
name: openg2p-farmer-registry
version: 0.0.0-develop
appVersion: "develop"
dependencies:
  - name: openg2p-registry
    version: 0.0.0-develop
    repository: https://openg2p.github.io/openg2p-helm
```

`values.yaml` only carries Farmer-specific overrides. All infrastructure defaults (Postgres, Keycloak, ingress, resources) come from the base chart. Overrides today are scoped under the base chart's release name:

```yaml
openg2p-registry:
  global:
    registryVariant: 'farmer-registry'
  staffPortalApi:
    image:
      repository: openg2p/openg2p-farmer-registry-staff-portal-api
      tag: "develop"
      pullPolicy: Always
  partnerApi: { ... }
  ...
```

### 4.1 Substitutions

| Field | Substitution |
|---|---|
| `Chart.yaml: name` | `openg2p-<registry_mnemonic>-registry` |
| `Chart.yaml: description` | rebuilt around the implementer's display name |
| `Chart.yaml: keywords` | drop `farmer-registry`, `agriculture`; add domain-relevant tags from `register_mnemonics` |
| `Chart.yaml: sources` | `https://gitlab.com/openg2p/g2p-advisor/<gitlab_user_handle>/<registry_mnemonic>-deployment` |
| `values.yaml: global.registryVariant` | `<registry_mnemonic>` |
| `values.yaml: <component>.image.repository` per service | `registry.gitlab.com/openg2p/g2p-advisor/<gitlab_user_handle>/<registry_mnemonic>-deployment/<service>` |
| Helm replicas + resources blocks per service | derived from `helm_resource_profile` |
| `values.yaml` ingress hosts | derived from `production_domain_name` |
| `questions.yaml` | Rancher catalog form — keep structure, replace Farmer-Registry strings |

The `appVersion` and chart `version` stay `0.0.0-develop` for `:develop`-tagged builds (matches the branch-equals-tag convention).

---

## 5. CI — `.github/workflows/`

The reference repo runs on GitHub Actions:

* `docker-build-backend.yml` — matrix-builds the three Python images on push when relevant paths change.
* `docker-build-db-seed.yml` — rebuilds db-seed when SQL changes.
* `docker-build-ui.yml` — rebuilds staff-portal-ui.
* `helm-publish.yml` — packages and publishes the wrapper chart to `openg2p-helm` on tag bumps.

The advisor's generated deployment repo **replaces these with a single `.gitlab-ci.yml`** that does the same thing on GitLab CI:

```
stages: [ build, publish ]
.build-backend: matrix over staff-portal-api / partner-api / celery
build-ui:       same shape, builds staff-portal-ui
build-db-seed:  builds db-seed image
publish-helm:   chart push (deferred for v2.0 — implementer ships chart from
                deployment repo, no public chart-museum push during build phase)
```

All jobs push to the project's GitLab Container Registry under `:develop`.

The `helm-publish.yml` analogue is **not generated for v2.0**. Phase 2 only needs Docker images live; Helm-chart publishing is a Phase 3+ concern when the implementer is ready to deploy to a real cluster.

---

## 6. Output: two GitLab repos per build

After Phase 2 completes successfully, the implementer's GitLab subgroup at `gitlab.com/openg2p/g2p-advisor/<gitlab_user_handle>/` contains:

```
<registry_mnemonic>-extension                 ← farmer-extension/ contents, substituted
└── (Python package, default branch: develop)

<registry_mnemonic>-deployment                ← docker/ + helm/ + .gitlab-ci.yml + tests/
├── docker/                                     (sibling structure to farmer-registry)
├── helm/openg2p-<registry_mnemonic>-registry/
├── .gitlab-ci.yml
├── docker-compose.sandbox.yaml                ← generated, not in upstream
└── tests/                                     ← generated from scratch (Farmer Registry has none)
    ├── api/   (pytest + httpx)
    └── ui/    (pytest-playwright)
```

Container Registry on `<registry_mnemonic>-deployment`:

```
registry.gitlab.com/openg2p/g2p-advisor/<handle>/<mnemonic>-deployment/
├── staff-portal-api:develop
├── partner-api:develop
├── celery:develop
├── staff-portal-ui:develop
└── db-seed:develop
```

---

## 7. Substitution map (orchestrator quick reference)

The literal strings the orchestrator must replace, verbatim. Each row says *where the literal appears*, *what to replace it with*, and *whether the match is global or anchored*.

| Find | Replace with | Scope |
|---|---|---|
| `farmer-extension` (path) | `<registry_mnemonic>-extension` | repo paths, develop.txt local-deps line |
| `farmer-registry` | `<registry_mnemonic>-registry` | Helm chart name, repo source URLs, README |
| `openg2p_registry_farmer_extension` (Python module path) | `openg2p_registry_<registry_mnemonic_underscored>_extension` | `pyproject.toml`, all imports inside the package, `app.py` |
| `openg2p-registry-farmer-extension` (PyPI-style name) | `openg2p-registry-<registry_mnemonic>-extension` | `pyproject.toml [project] name`, install lines |
| `openg2p/openg2p-farmer-registry-<service>` (image refs) | `registry.gitlab.com/openg2p/g2p-advisor/<handle>/<mnemonic>-deployment/<service>` | every `develop.txt` first line, Helm `values.yaml` image blocks |
| `Farmer Registry` / `Farmer-Registry` (display) | implementer display name | READMEs, Chart.yaml `description`, Rancher `display-name` |
| `farmer-registry`, `agriculture` (keywords) | derived from `register_mnemonics` | `Chart.yaml` keywords list |
| `registryVariant: 'farmer-registry'` | `registryVariant: '<registry_mnemonic>'` | `values.yaml` |
| ID-generator hard-coded prefix dispatch | regenerated from `functional_id_encoding_pattern` | `g2p_id_generator_service.py` body only |
| Per-Register model files (`farmer.py`, `household.py`, …) | regenerated wholesale | `register_domain/models/` |
| Per-Register sample-data SQL (`g2p_register_lands.sql`, …) | regenerated wholesale | `sample_data/register-data/` |
| `g2p_register_definitions.sql` rows | regenerated wholesale | `configurations/register-metadata/` |
| `app.py` body | regenerated wholesale (imports + `migrate_database`) | extension root |
| GitHub Actions YAML in `.github/workflows/` | replaced with single `.gitlab-ci.yml` in deployment repo | not in extension repo |

**Things explicitly NOT substituted** (kept verbatim because they are upstream contracts):

* The installed import name `openg2p_registry_extensions` (`pyproject.toml` `[tool.hatch.build.targets.wheel.sources]` target).
* Class-name prefixes `G2PRegister`, `G2PRegisterHistory`, `G2PIntakeForm`, `G2PIdGeneratorService`.
* `__tablename__` prefix `g2p_register_`, `g2p_register_history_`, `g2p_intake_form_`.
* The `:develop` tag (always — release tagging is out of scope for the build phase).
* `git://...` upstream library URLs in `develop.txt`.
* Dockerfile bodies for the four backend services (`farmer` does not appear in them).

---

## 8. Open items for the orchestrator

- **`local_deps/` lifecycle.** `parse_service.py` populates this at build time on the upstream repo. The deployment repo's `.gitlab-ci.yml` must run the same step. Sibling extension repo on GitLab is fetched via the GitLab job's deploy token.
- **Python package name underscoring.** `<registry_mnemonic>` is dash-separated by validation. The Python module path needs `_` substitution (e.g. `health-worker` → `openg2p_registry_health_worker_extension`). Helper in the orchestrator.
- **Person-vs-Geo-vs-plain Register classification.** `app.py` and the model files assume a per-Register decision about which base classes to inherit (`G2PPerson`, `G2PGeo`, `G2PFarmer`-style mixin). This is not currently captured in Discovery; the orchestrator infers it from `register_columns` (presence of person columns ⇒ `G2PPerson`; presence of geo columns ⇒ `G2PGeo`). If the inference is unreliable in practice, add a Phase 2 Discovery item `register_class_kinds`.
- **`score_compute` / `ingestion_pipeline` blanking.** Decide between (a) leave as empty `__init__.py` only, or (b) drop the directories entirely. Option (a) is safer if anything in core imports them by path; verify before generating.
- **Rancher `questions.yaml`.** Carries Rancher catalog form fields with Farmer-Registry-specific labels. For v2.0 the orchestrator regenerates a minimal version with the implementer's display name; full catalog parity is deferred.
