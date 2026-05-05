# g2p-advisor-v2

Design document and roadmap for the next generation of the OpenG2P Advisor — a hosted, login-based desktop-style web app that walks an implementer through deploying OpenG2P, generates a working baseline of customised code in a local sandbox, and hands it off to the implementer when they're satisfied.

This is the **design-phase README**. No code yet. Captures the discussion that produced this design so the implementation work has a single starting point.

---

## What this is

g2p-advisor-v2 is the production successor to the prototype at [`/Users/puneet/Documents/OpenG2P/repos/g2p-advisor`](../g2p-advisor). It serves system integrators and government departments implementing OpenG2P — typically Registry, with PBMS and other modules to follow.

It is hosted (not desktop), single-tenant, login-based via Keycloak, and runs on an AWS host. Initial concurrent usage is expected to be under 10 implementers at a time.

## Relationship to other repos

| Repo | Role |
|---|---|
| [`g2p-wiki`](../g2p-wiki) | The knowledge base. Built once, consumed at runtime by the advisor. Replaces v1's RAG entirely. The wiki has its own README and CLAUDE.md describing its internals. **Out of scope for this README.** |
| [`g2p-advisor`](../g2p-advisor) (v1) | The prototype. Remains runnable as reference. v2 is a fresh implementation, not a refactor; selected components (Keycloak auth pattern, build executor pattern, chat UI scaffold) are copied and adapted. |
| `openg2p-documentation` | The GitBook source. Authored by the OpenG2P team. Ingested into the wiki. The advisor never reads gitbook directly; it reads the wiki layer. |
| `g2p-advisor-v2` (this repo) | The advisor app itself. Reads from g2p-wiki, persists per-user/per-project state in Postgres, generates code in per-project workspaces, runs sandboxes via docker-compose. |

## Two operating modes

The app has a hard mode toggle in the UI. The LLM cannot switch modes implicitly; it can only suggest a transition when intent is clear, with explicit user confirmation.

### Chat mode

A conversational interface for general OpenG2P questions. Reads the wiki's index, drills into relevant pages, synthesises an answer, cites pages with `[[wiki-link]]` references and Gitbook URLs. Some chat history is preserved per user for context.

Not project-scoped. One ongoing chat per user (threading deferred to later versions).

### Project mode

The primary value proposition. The advisor walks an implementer through a phased implementation effort, with the wiki's playbooks (currently the Registry use-case-implementation playbook) as the operating contract.

A user can have multiple projects open simultaneously and switch between them. Each project has its own state, sandbox, working_case, and chat thread.

## Phases (Project mode)

The playbook in the wiki defines the phases. v2.0 covers:

- **Phase 1: Requirements** — pure conversation. Advisor walks Discovery items from the playbook, captures answers into the project's working_case, runs Product Feature Discovery against the wiki's Registry feature set, identifies gaps, produces a Requirements Analysis Report.
- **Phase 2: Build** — code generation, build, sandbox, iterative refinement, handover. Covered in detail below.

**Deferred to v2.1+:**
- **Phases 3–5 (Sandbox, Pilot, Full Rollout)** — these are about the *implementer's* environments, not the advisor's local sandbox. Advisor's role becomes guidance + checklists rather than direct execution. Designed but not built in v2.0.

## Off-topic handling in Project mode

The advisor classifies each user message in Project mode and behaves accordingly:

| User message intent | Advisor behaviour |
|---|---|
| Directly relevant to current phase | Answer in flow |
| Related to OpenG2P broadly but off the current phase | Brief answer + gentle redirect back to the phase |
| Unrelated to OpenG2P | Polite redirect: *"For general queries, switch to Chat mode."* |

The model makes this call with appropriate prompting; not deterministic, but good enough.

## The kickstart-then-handover model (Phase 2)

The advisor does NOT integrate with the implementer's git repo or CI/CD during iteration. Instead:

1. **Generation phase (advisor-owned, iterative):**
   - Advisor clones reference repos (e.g., farmer-extension, registry-docker) into its per-project workspace
   - Generates customisations based on the project's working_case (which Registers, which fields, which IDs, etc.)
   - Builds Docker images
   - Deploys to a per-project local sandbox (docker-compose stack on the AWS host)
   - User exercises the sandbox, gives feedback, advisor iterates

2. **Handover (one-time):**
   - When the user is satisfied, the advisor packages everything into a tarball: customised code repos (with a clean local git history), built Docker images (as `docker save` archives), generated helm charts, configuration files, and a manifest describing the customisation decisions
   - User downloads the tarball, integrates into their own git, deploys to their own environments
   - Advisor's job is done

Why this model:
- No implementer git credentials needed during iteration
- No risk of dirty commits going to implementer's repo
- Implementer gets a clean baseline with working v0
- Iteration is fast and contained; handover is one bulk transfer

## The iteration loop (per change during Phase 2)

Each significant change goes through an explicit approval gate:

1. **Propose** — advisor reads wiki + working_case, generates a customisation plan
2. **Apply** — advisor writes files into workspace; UI shows file diffs side-by-side
3. **Build** — runs build commands (mvn, npm, docker build), streams logs
4. **Deploy** — tears down old sandbox, brings up new docker-compose stack
5. **Test** — user exercises the running sandbox at `https://advisor.example.com/projects/<id>/sandbox/`
6. **Feedback** — user gives feedback, loop returns to step 1

For v2.0: explicit approval per change. Later versions can offer auto-approve modes for power users.

The advisor maintains a local git history per project workspace so the user can roll back to any prior version.

## Local sandbox

Each Project gets its own docker-compose stack on the AWS host:

- Postgres + customised registry services (staff-portal-api, partner-api, celery, frontend portal) + Keycloak realm seeded with a default admin
- Dynamically allocated port range per project
- Reverse-proxied through the advisor at `https://advisor.example.com/projects/<id>/sandbox/`
- Authenticated via the advisor's Keycloak session — only the project owner can access
- Auto-start on first access, auto-stop after 4h idle
- Persistent disk volume per project; "Reset Sandbox" clears state

Resource budget per project: roughly 4–8 containers, 2–4 GB RAM, ~5–10 GB disk. With <10 concurrent projects, the AWS host (16–32 GB RAM, ~200 GB disk) is comfortably sized.

## Multiple projects

A user can have many projects. Each project is one implementation effort (e.g., "Country X Health Workers Registry").

UI:
- Project mode left sidebar: list of user's projects, current phase, status, "New Project" button
- Switching projects is one click; the chat thread, working_case, sandbox, artifacts all swap to the selected project
- A project can be in any phase independently of other projects

Postgres schema (sketch):
```
users           (synced from Keycloak)
projects        (id, user_id, name, current_phase, status, created_at)
sessions        (id, project_id, started_at, ended_at)
messages        (id, session_id, role, content, created_at)
working_cases   (project_id, key, value, set_at)  // structured facts per Discovery item
artifacts       (project_id, phase, kind, path, created_at)
reports         (project_id, phase, content, version, approved_at)
```

## Memory architecture

Four distinct layers, each with a clear purpose:

| Layer | Where | Purpose | Lifetime |
|---|---|---|---|
| **Working case** | Postgres JSONB on `projects` | Structured facts the implementer has provided, keyed by Discovery item IDs from the playbook (e.g., `country`, `registry_purpose`, `registers`, `register_columns`) | Lives with the project indefinitely |
| **Conversation history** | Postgres `messages` table | Full chat log per session | Persists; LLM only sees recent N + auto-summary of older |
| **Phase artifacts** | Files on disk + Postgres index | Reports, customised code repos, Docker images, Helm output | Persists with project |
| **Wiki context** | Read-only from `g2p-wiki/` filesystem | Playbooks, entity pages, source pages, lessons | External; advisor reads, never writes |

The working_case schema follows the playbook's Discovery item IDs. When the playbook is updated (new items added, renamed), the working_case adapts automatically. No advisor code change needed to support new questions.

For each LLM turn the advisor builds a prompt of the form:

```
System: <base advisor prompt>
        <CLAUDE.md from wiki>
        <current mode and phase>
        <playbook page for current phase>
        <working_case JSON>
        <recently-relevant wiki pages>
        
History: <last N messages, summary of older>

User: <current message>
```

OpenAI prompt caching (when used) keeps the static parts cheap across turns within a project session.

## Feedback into the Wiki

When a Project session ends, the advisor produces a session digest using an LLM call:
- Captures: what the user asked that the wiki didn't fully resolve, what unexpected gaps came up, what tactical choices the implementer made and why
- Auto-PII-scrubbed (Presidio + LLM scrub) — country names, org names, emails, IPs, project codenames removed or generalised
- Lands in `g2p-wiki/lessons/proposed/<id>.md` with a redaction log

An admin reviews the proposed lesson, edits if needed, approves (move to `g2p-wiki/lessons/`) or rejects.

The advisor reads `g2p-wiki/lessons/` alongside the wiki when answering future questions — past lessons inform future advice.

**Cross-session pattern analysis** (e.g., "five customers asked about MOSIP integration → improve the playbook") is **deferred** until enough sessions exist to make patterns meaningful.

## Wiki access

Both modes go through a typed `WikiClient` ([`src/lib/wiki/client.ts`](src/lib/wiki/client.ts)) that reads the `g2p-wiki` repo from disk. The synthesised `wiki/` tree is the primary runtime source; `raw/` is also accessible (read-only, path-traversal-guarded) for cases where the synthesised pages don't carry enough detail.

**Wiki tools** exposed to the LLM in both Chat and Project modes (declared in [`src/lib/llm/tools.ts`](src/lib/llm/tools.ts)):

- `wiki_search(query, limit?)` — substring search across synthesised wiki pages, ranked. Default limit 15, max 40. Returns ~600-char paragraph-snapped excerpts.
- `wiki_get_page(slug)` — fetch a page's full body + frontmatter (truncated at 30K chars).
- `wiki_list_by_type(type)` — enumerate pages of a given type (concepts, entities, etc.).
- `wiki_grep(pattern, pathPrefix?, maxHits?, contextLines?)` — regex grep across BOTH `wiki/` and `raw/` markdown/yaml files. Returns matching lines with surrounding context.
- `wiki_read_raw(path)` — read an original Gitbook / repo file from `raw/` by relative path. Path-traversal-guarded; only files under `raw/` are accessible.

**Project-mode-only mutation tools** (declared on the same loop, gated by a `recording` callback context):

- `record_discovery_answer(id, value)` — persist a Discovery item answer into `working_case` and emit an SSE update. Replaced the old `g2p-advisor:record` fenced-text protocol; the regex parse is kept as a fallback only.
- `phase_complete(phase)` — advance the project to the next phase and emit an SSE event.

A shared `runToolLoop()` helper handles the function-calling loop: model emits tool calls → server dispatches via `WikiClient` (or recording callbacks for the mutation tools) → results fed back into the conversation → model produces final streamed response. Tool calls are not surfaced to the user, only logged server-side. Cap at 20 iterations.

**Playbooks are special.** Phase walkthrough pages (e.g., the Registry use-case-implementation guide) are deliberately structured (`#### item_id` + bulleted Discovery item fields). The standard source-synthesis pass collapses that structure into prose. So playbooks bypass synthesis: a `mirror:playbooks` step in the wiki tools copies them verbatim from `raw/gitbook/` into `wiki/playbooks/<slug>.md`, with frontmatter added. `WikiClient.getPlaybook("registry")` reads from there.

## Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Web app | Next.js 14+ (App Router), TypeScript | Same as v1 |
| LLM | OpenAI API (ChatGPT) with function calling | Same as v1; tool loop is new in v2 |
| Database | Postgres | No pgvector — embedding pipeline removed entirely |
| Auth | Keycloak | Reuse the v1 integration pattern (deferred — mock auth in v0.1) |
| Build executor | Per-project shell on the AWS host, run as non-root user | Adapted from v1 (Phase 2+, deferred) |
| Sandbox runtime | Docker Compose per project | New in v2 (Phase 2+, deferred) |
| Wiki access | Typed `WikiClient` over filesystem reads of `g2p-wiki/`; LLM accesses via function-calling tools | Replaces RAG entirely. See "Wiki access" above. |

## What's deferred

Explicit non-goals for v2.0, to be revisited later:

- **Phases 3, 4, 5** (Sandbox/Pilot/Full Rollout) — guidance only in v2.0; full execution support in v2.1+
- **Image push to Docker Hub** during iteration — defer credentials handling; tarball handover only
- **Git push to implementer's repo** during handover — tarball download only in v2.0
- **Cross-session pattern analysis** — needs scale of accumulated sessions
- **Per-project containers (vs same-host workspaces)** — same-host with per-project dirs and quotas in v2.0
- **Multi-tenant** — single-tenant deployment first
- **Real-time multi-user collaboration on a project** — single user per project initially
- **Mobile UI** — desktop-first
- **Voice / image input** — not in v2.0

## Open design questions

These are still being discussed. Captured here to avoid losing them; not yet decided.

1. **Workspace lifecycle.** When does an inactive project's workspace get cleaned up? Current default proposal: 60 days idle → archive workspace as tarball, delete from disk; user can request restore.
2. **"I'm satisfied" criteria.** What checks should the advisor run automatically before offering handover? E.g., all Discovery items answered, build succeeded, sandbox running, at least one user interaction recorded.
3. **Fresh restart during iteration.** Support "actually let's start over" as a workspace wipe + regeneration.
4. **Sandbox auth model.** The implementer's sandbox has its own Keycloak realm with its own users. Advisor seeds it with a default admin (`admin@local`, generated password). User logs in via that.
5. **First milestone scope.** v2.0 = Chat mode + Project mode covering Phases 1 and 2 (with handover at end of Phase 2). Phases 3+ deferred. Confirmed.

## Build sequence (when implementation starts)

Roughly the order in which components should be built:

1. **Scaffold** — Next.js app, Postgres schema migrations, Keycloak integration (port pattern from v1)
2. **Wiki reader** — module that reads `g2p-wiki/` from disk, exposes pages by slug, provides full-text search
3. **OpenAI client + prompt builder** — system-prompt assembly with CLAUDE.md, mode/phase context, working_case
4. **Chat mode UI** — single-thread chat, wiki-grounded answers, citations
5. **Project schema and CRUD** — projects, sessions, messages, working_case
6. **Project mode UI** — sidebar, project switcher, phase strip, chat thread per project
7. **Phase 1 walkthrough** — Discovery item flow, working_case writes, gap analysis, Requirements Report
8. **Workspace executor** — file ops, git ops, shell commands, log streaming
9. **Phase 2 generation** — code generation, build, diff approval gates
10. **Sandbox runner** — docker-compose per project, port allocation, reverse proxy
11. **Iteration loop** — propose / apply / build / deploy / feedback cycle
12. **Handover** — tarball packaging and download
13. **Lesson proposer** — session digest, PII scrub, write to `g2p-wiki/lessons/proposed/`

A working v2.0 ships when steps 1–12 are done. Step 13 can land in v2.0 or v2.1 depending on appetite.

## Status

**v0.1 in progress.** Chat mode and Project mode (Phase 1 walkthrough) implemented; Phases 2–5 stubbed in the UI. Mock auth (Keycloak deferred).

---

# Running v0.1

## Prerequisites

- Node.js 20+
- Docker (for the local Postgres)
- A checkout of [`g2p-wiki`](../g2p-wiki) at `../g2p-wiki` relative to this repo (or set `WIKI_PATH`). The wiki must have been ingested at least once (`npm run ingest:gitbook` in `g2p-wiki/tools`) so the playbook page is available under `raw/gitbook/`.
- An OpenAI API key.

## First-time setup

```bash
cd /Users/puneet/Documents/OpenG2P/repos/g2p-advisor-v2

cp .env.example .env
# Edit .env — set OPENAI_API_KEY at minimum.

npm install
npm run db:up           # starts Postgres in Docker
npm run migrate         # applies migrations/0001_init.sql
```

## Running

```bash
npm run dev
```

Open http://localhost:3000.

You'll land on `/projects` (Project mode by default). Toggle to Chat mode via the top-right control.

## What works in v0.1

- **Chat mode** (`/chat`): single-thread chat per user, grounded in the wiki (CLAUDE.md + index inline; the model navigates and answers). SSE streaming.
- **Project mode** (`/projects` and `/projects/<id>`):
  - Create / list / select projects
  - Phase strip showing current phase
  - **Phase 1 walkthrough** (Requirements Analysis): the advisor walks Discovery items from the playbook, captures answers via structured tags emitted in the LLM stream, displays the working_case live in the right-hand panel
  - Working case persists to Postgres
  - On phase completion the advisor advances `current_phase` to 2

## What's stubbed

- Phases 2–5 walkthroughs — the UI shows a "coming soon" panel. The Phase 2 generation/build/sandbox flow is the next major piece of work.
- Authentication — mock user from `MOCK_USER_*` env vars. Keycloak integration is the next step before any multi-user deployment.
- Lesson-feedback into the wiki — sessions don't yet emit a digest.
- PII scrubber — not needed until lesson-feedback lands.

## TODOs (known architectural shortcuts to address soon)

### 1. ~~Wiki access is bypassed — replace with a typed `WikiClient` + tool-calling~~  ✅ DONE (2026-05-03)

Implemented. See the [Wiki access](#wiki-access) section above for the architecture. Closed both the `raw/`-bypass on the advisor side and the synthesis-collapses-playbooks problem on the wiki side. Files added: `src/lib/wiki/client.ts`, `src/lib/llm/tools.ts`; obsolete `src/lib/wiki/reader.ts` removed; wiki repo gained `tools/src/mirror/playbooks.ts` + `mirror:playbooks` CLI step wired into `update.sh`.

### 2. Validate "volunteered info" capture

The Phase 1 prompt now explicitly tells the model to scan user messages for facts that map to Discovery items even when the corresponding question hasn't been asked yet (e.g., "I'm from the Ministry of Health" → records `implementing_organisation`). Worth confirming this works reliably across a few real conversations.

### 3. Citations in Chat-mode answers

Once the `WikiClient` lands and Chat-mode answers are grounded, surface citations as both:
- `[[wiki-link]]` (internal navigation slug)
- A clickable `https://docs.openg2p.org/...` link

The chat system prompt already requests this, but without page-body grounding the model rarely produces useful citations.

### 5. Requirements doc versioning + wiki feedback (lessons as a synthesis input)

**Two coupled concerns.** Best designed independently even though both fire on the same trigger ("approved" event):
- **Requirements doc versioning** — the deliverable the implementer takes away. Multiple versions over time as they refine.
- **Wiki feedback** — generalised, anonymised lessons that flow back into the wiki's synthesis pipeline so future advisor sessions get smarter for OTHER implementers.

**Settled design decisions** (from earlier discussion):

- **Storage:** new `requirements_documents` table with `(project_id, version, status, content_md, working_case snapshot, source, approved_at, approved_by)`. Status: `draft | approved | superseded`. Content is markdown.
- **`working_case` stays the source of truth.** The doc regenerates from it. Free-form markdown editing of the doc is deferred — keep doc and working_case in lockstep first.
- **Generation triggers:** auto on `g2p-advisor:phase_complete` event (v1), manual "Regenerate" button (v2+ as user edits answers), manual edit/save (deferred).
- **Approval:** approving a new version automatically marks the previous approved version as `superseded`. Multiple drafts may coexist; only one approved at a time.
- **PII scrubber: LLM-only initially.** Add Microsoft Presidio as a sidecar later only if real leakage shows up. Scrub list includes country names, department names, project codenames, specific scale numbers, vendor names — not just standard PII.
- **Pattern extraction: LLM-decided** (we'll review results). Multiple lesson candidates per approved doc are expected.
- **Admin review:** single admin (you) for now. Lesson candidates land in `g2p-wiki/lessons/proposed/` as plain markdown; approve via `git mv` to `g2p-wiki/lessons/`. No multi-admin review UI yet.
- **Feedback timing:** on-approval (not nightly batch). Switch to batch only if it gets noisy.

**Wiki integration approach (Pattern C — lessons-as-synthesis-input):**

Lessons are NOT just a parallel pile of pages the model finds via search. They're a **feedback layer that flows back through the same synthesis pipeline that built the rest of the wiki**. Specifically:

```
Approved lesson lands at g2p-wiki/lessons/<id>.md   ← standalone, queryable, citable
       ↓
Next `npm run synthesise:cross` reads lessons/ alongside entities/ and sources/
       ↓
wiki/concepts/* and wiki/comparisons/* regenerate, incorporating lesson insights
       ↓
Concept pages now reference [[lesson-...]] in a "Lessons from real implementations"
section. The advisor's wiki_search / wiki_get_page tools find both standalone
lessons AND the integrated concept pages.
```

This way each lesson is BOTH a durable artefact (provenance preserved, retractable, individually citable) AND an input to synthesis (knowledge actually compounds in the wiki rather than accumulating as a parallel pile). Matches how human knowledge bases work — a chapter (concept page) cites case studies (lessons) and synthesises their insights, but the case studies stay separately referenceable.

**Wiki-side changes required for Pattern C:**

- Add `lesson` page type to CLAUDE.md schema. Body sections: `## Pattern`, `## When it applies`, `## Tactical guidance`, `## Anonymised origin`.
- `synthesise:cross` ([tools/src/synthesise/cross.ts](../g2p-wiki/tools/src/synthesise/cross.ts)) reads `lessons/` in addition to `entities/` + `sources/`. Cross prompt instructs: "incorporate lesson insights into concept/comparison pages where applicable; reference via `[[lesson-...]]` rather than restating".
- Add `lesson` to `wiki/index.md` grouping and to the lint's `REQUIRED_BODY_SECTIONS` map.
- Lessons themselves are admin-curated content (not LLM-synthesised). They feed INTO synthesis but aren't outputs of synthesis.

**Advisor-side: `WikiClient.listByType` extended to accept `lesson`. Otherwise no changes — existing `wiki_search` and `wiki_get_page` find lesson pages naturally.**

**Build sequence (pause-able between groups):**

| # | What | Effort |
|---|---|---|
| 5.1 | `requirements_documents` table + auto-generation on phase complete (renders MD from working_case + playbook) + GET endpoint for latest version | ~2 hours |
| 5.2 | Read-only requirements doc tab in project view (renders the MD) | ~2 hours |
| 5.3 | Approve / Regenerate buttons + version history dropdown + diff view | ~3 hours |
| 5.4 | PII scrub + lesson extraction pipeline (LLM-only). Writes to `g2p-wiki/lessons/proposed/` | ~6 hours |
| 5.5 | Admin review queue (initial: just the proposed/ folder + git mv pattern). Wiki-side changes for Pattern C — add `lesson` page type to schema, update `synthesise:cross` to read lessons/, lint rules | ~3 hours |
| 5.6 | (Optional, deferred) free-form markdown editor for the doc; multi-admin review UI | ~4 hours each |

Steps 5.1–5.3 deliver the implementer-facing requirements doc with versioning. Steps 5.4–5.5 close the wiki feedback loop. Step 5.6 is polish.

**Two open items (don't block start):**
- Multi-admin model: deferred until there's a second reviewer. Today: single admin via filesystem PRs.
- Free-form doc editing: deferred until implementers ask for it.

### 4. Sessions + gap detection + feedback loop into the wiki

**Current state:** the advisor stores every chat message and every captured Discovery fact, but does NOT have:
- A **session** concept (all messages for a project are one flat thread; no notion of "this implementer worked on this from time X to Y").
- **Gap detection** — when the LLM can't find something in the wiki, it improvises and nothing is logged.
- **Feedback loop into the wiki** — the wiki receives no signal from advisor sessions; lessons don't accumulate.

This is the second-biggest unmet design intent after the wiki bypass (TODO #1).

**Target architecture:**

```
RUNTIME → DIGEST → PROPOSAL → ADMIN REVIEW → WIKI
```

1. **Runtime capture:** every advisor message tagged with a `session_id` (auto-opened on first message, auto-closed after idle); every detected gap written to a `wiki_gaps` table.
2. **Session-end digest:** an LLM pass produces a summary of what was discussed, plus extraction of any gaps the active mechanism missed.
3. **PII scrub:** Presidio + LLM scrub — country-specific names, org names, emails, IPs, project codenames removed/generalised.
4. **Proposal:** scrubbed digest lands in `g2p-wiki/lessons/proposed/`; gap entries land in `g2p-wiki/wiki/research-queue.md` (which already exists from earlier wiki-side work).
5. **Admin review:** approved lessons move to `g2p-wiki/lessons/`; gaps stay in research-queue with status updates.
6. **Next ingest** picks up `lessons/` and the advisor reads them alongside the wiki — past sessions inform future advice.

**Gap detection — two complementary mechanisms:**

- **Active:** the LLM emits a fenced `g2p-advisor:wiki_gap` tag during conversation when it notices a missing topic. Same pattern as `g2p-advisor:record`.
  ```
  ```g2p-advisor:wiki_gap
  {
    "topic": "Fayda national ID integration",
    "user_question": "How do we authenticate field agents using Fayda?",
    "what_wiki_says": "Generic OIDC pattern via eSignet; no Fayda-specific guidance.",
    "what_would_help": "Country-specific MOSIP/Fayda integration guide."
  }
  ```
  ```
- **Passive:** session-end LLM pass extracts gaps the active mechanism missed (often the model only realises in retrospect).

Both flow into the same `wiki_gaps` table.

**Build order (in rough priority):**

| # | What | Effort |
|---|---|---|
| 4.1 | Add `sessions` table; tag each message with `session_id`; auto-open on first message, auto-close after N hours idle | ~50 lines + migration |
| 4.2 | Add `wiki_gaps` table (project_id, session_id, topic, user_question, what_wiki_says, what_would_help, source `active`/`passive`, status, created_at) | ~30 lines + migration |
| 4.3 | Add `g2p-advisor:wiki_gap` tag to Phase 1 and Chat-mode prompts; server-side parse + write | ~40 lines |
| 4.4 | UI: small "knowledge gaps" panel in project view (collapsible) — implementer sees what's been logged | ~80 lines |
| 4.5 | Session-end digest: LLM pass produces summary + missed-gap extraction; lands in `session_digests` table | ~120 lines |
| 4.6 | PII scrub pipeline: Presidio + LLM scrub; produces a "safe digest" | ~100 lines + Presidio dep |
| 4.7 | Promotion to wiki: scheduled job writes scrubbed digests to `g2p-wiki/lessons/proposed/` and gap entries to `g2p-wiki/wiki/research-queue.md`; admin reviews via git PR | ~80 lines |

Steps 4.1–4.3 are the runtime capture layer (advisor-side only). Steps 4.5–4.7 are the feedback-to-wiki layer.

**Recommended sequencing:** ship 4.1–4.3 first. That captures sessions structurally and starts logging gaps — high signal value on its own, since you'll see what the wiki actually misses. Validate over a few real conversations before investing in the digest + scrub pipeline (4.5–4.7).

**Open design decisions to settle before building:**

1. **Session boundary policy.** What auto-closes a session? Default proposal: idle for 4 hours, plus an explicit "End session" button. Plus: implicit close on project unmount or explicit project close.
2. **Gap UI placement.** Silent log only? Inline "logged a gap" toast when one fires? Persistent collapsible panel listing all gaps for the project? Default proposal: small toast on fire + collapsible side panel for the cumulative list.

### 6. Section-aware wiki query tool (`wiki_query`) — Karpathy's "qmd" pattern

**Status note (2026-05-04):** the related cheap wins from the same discussion — `wiki_grep`, `wiki_read_raw` exposing `raw/`, `wiki_get_page` truncation 8K → 30K, `MAX_ITERATIONS` 6 → 20, richer paragraph-snapped search excerpts (default limit 15) — have all been applied. See the [Wiki access](#wiki-access) section for the current tool surface. This TODO is now narrower in scope: just the section-aware splitter described below.

**Problem:** even with the richer ~600-char paragraph-snapped excerpts, `wiki_search` still returns a windowed view rather than an author-bounded unit, and `wiki_get_page` still returns the whole page when often only one section is relevant.

**Proposal:** add a tool `wiki_query(query, n?)` that returns the top-N matching **sections** (the smallest `##`/`###` block containing the hit), each with its slug, heading path, and full section body (~500–1.5K tokens typical). Karpathy calls this "qmd" in his LLM-Wiki article — markdown headings as a free, author-curated index, beating both vector chunks and substring excerpts.

**Why it's worth doing:**
- **Quality up:** model picks from real section content as a coherent authored block with heading context.
- **Cost down:** tool-result tokens drop further; often eliminates a search→get_page round-trip. Incremental ~15–25% reduction on top of the search/excerpt improvements already shipped.
- **Model-agnostic:** helps any model (current `gpt-4o-mini` and any future Sonnet/Haiku/Llama).
- **Cheap to build:** ~1–2 hours. Section splitter (~30 lines), section index built at wiki-load time, one new tool definition + dispatch case, prompt update.

**What it doesn't replace:**
- `wiki_get_page` stays for whole-page mental models (reading a playbook end-to-end).
- `wiki_grep` stays for raw/ scans and regex needs.
- The Phase-1 playbook is still loaded whole via `getPlaybook` — separate path, untouched.

**Files to touch:**
- [src/lib/wiki/client.ts](src/lib/wiki/client.ts) — section splitter, section index in `loadAllPages`, `query(text, n)` method.
- [src/lib/llm/tools.ts](src/lib/llm/tools.ts) — `wiki_query` tool definition + dispatch case.
- [src/lib/prompts/chat.ts](src/lib/prompts/chat.ts) and [src/lib/prompts/phase1.ts](src/lib/prompts/phase1.ts) — instruct the model to prefer `wiki_query` for narrow lookups.

**Sequencing:** worth doing BEFORE any model swap, so a future Sonnet-vs-mini comparison measures the model change cleanly rather than conflating it with a tools change.

### 7. Re-add `wiki/index.md` to system prompts if quality drops

**What changed (2026-05-04 / 2026-05-05):** the inlined `wiki/index.md` was removed from the Chat-mode system prompt (2026-05-04) and then also from Project-mode (2026-05-05). `CLAUDE.md` (~5K tokens) was additionally dropped from Project-mode (2026-05-05) — Chat keeps it. Reason: a Project-mode turn was pushing ~50K input tokens, blowing past Anthropic Tier-1 TPM. After all three drops, Project-mode system prompt is ~20K and Chat-mode ~7K. Both modes discover pages via `wiki_list_by_type` on demand instead of from the inlined index. Project mode now redirects "deep" wiki questions ("explain X in detail", "how does Y work", multi-page architecture questions) to Chat mode; brief clarifying questions are still answered inline via wiki tools.

**What "browse-all-pages-at-a-glance" gave us, and what we lost:**

`wiki/index.md` is the auto-maintained catalog of every wiki page — slug, title, type, and a one-line summary per page (a few hundred entries today). Inlining it gave the model an upfront mental map of the whole knowledge graph: it could route to the right page in zero tool calls because it could see *all* candidate titles + summaries at once.

Without it, the model has to:
- Call `wiki_list_by_type` first (one tool round-trip per category — concept / entity / source / comparison / playbook) to discover what exists. Returns slug + title only — no summaries.
- OR guess keywords and call `wiki_search` / `wiki_grep` and hope the right page surfaces in the top hits.

**Likely quality consequences to watch for:**
- **Worse routing on broad / cross-cutting questions.** "How does eligibility relate to scoring?" used to let the model see both `concept-eligibility` and `concept-targeting-and-scoring` titles + summaries side-by-side and pick both. Now it has to enumerate concepts, scan slugs, then call get_page on each guess.
- **Missed cross-references.** When a question maps to a page whose title doesn't contain the obvious keyword (e.g. asking about "outbound webhooks" → answer lives in `entity-event-bus`), the inlined index's summary line would have flagged it. Search/grep on "webhook" might miss it entirely.
- **Extra tool round-trips per turn.** What used to be 1–2 tool calls might now be 3–4. Within the 20-iteration cap so functional, but slower + slightly more cost.
- **Potential "I couldn't find anything" misses** when the model gives up after one search instead of enumerating.

**When to revisit this TODO:**
- If real chat usage shows shallow / wrong-page answers compared to before, restore the inlined index.
- If you upgrade Groq to Dev tier (TPM jumps from 12K → ~30K for Llama 3.3 70B), the size constraint disappears — restoring inline becomes free.
- If TODO #6 (`wiki_query` / qmd section-aware tool) lands first, the per-call token cost drops enough that the index might fit again on free tier.

**To restore (if needed):**
- [src/lib/prompts/chat.ts](src/lib/prompts/chat.ts) — re-add `wikiIndex: string` to `ChatSystemPromptArgs` and re-inline it after the CLAUDE.md block.
- [src/app/api/chat/route.ts](src/app/api/chat/route.ts) — re-destructure `index` from `getContextBundle()` and pass `wikiIndex: index` again.
- The git history before this commit has the exact snippet.

**Note:** Project-mode still inlines the full playbook + Discovery items (which are mode-specific and indispensable to the walkthrough); both `wiki/index.md` and `CLAUDE.md` are now dropped from Project mode. The playbook itself (~14K tokens) plus prompt boilerplate + tool defs gives a Project-mode system prompt of ~20K tokens. Once the Anthropic account is on Tier 2+, `PROJECT_MODEL` can be flipped from Haiku back to `claude-sonnet-4-6` and `CLAUDE.md` (and optionally `wiki/index.md`) could be re-inlined for richer routing of clarifying questions inside Project mode — but as of now those are deliberately deferred to Chat mode via the rule-8b redirect.

### 8. Add an "Agent Guidance" section to `g2p-wiki/CLAUDE.md` (Karpathy-style agent.md pattern)

**What this is.** Karpathy's LLM-Wiki article describes an `agent.md` (or `CLAUDE.md`, same thing) — a contract file at the wiki root that tells consuming agents how the wiki is structured AND **how to query it well**. We have the structural half today (`g2p-wiki/CLAUDE.md` defines page types, synthesis rules, lint enforcement). We're missing the operational half.

**Why this matters.** Both Claude CLI (when run in `g2p-wiki/`) and the advisor (which inlines `CLAUDE.md` via `getContextBundle()`) read this file. One file, two consumers, both benefit equally. The current omission caused a real bug — Gemini answered "what are the major modules?" with Registry Gen 2 sub-components because it routed to `wiki_list_by_type("entity")` and didn't realise that `source`-type pages contain the authoritative top-level overviews. The wiki HAD the answer (`source-gitbook-readme` literally lists the four modules) — Gemini just didn't know to look there.

**Proposed addition to `g2p-wiki/CLAUDE.md`:** a new `## Agent Guidance — recommended retrieval patterns` section with operational hints, e.g.:
- *"For 'major modules / landscape / overview' questions: start with `source` pages. `source-gitbook-readme` is the canonical OpenG2P platform overview; it names the four core modules."*
- *"For specific 'what is X' questions where X is a concrete thing: try `concept-X` then `entity-X`."*
- *"For deployment / how-to questions: load the relevant `playbook-*` page directly by slug."*
- *"Source pages are NOT raw — they're cleaned, summarised top-level pages keyed to canonical Gitbook sections."*
- *"If a question seems to span multiple modules (Registry + PBMS + SPAR + Bridge), check `comparison-*` pages — they synthesise across modules."*

**Why park this as a TODO instead of doing it now:** the file lives in `g2p-wiki/`, not the advisor repo. It's a wiki-side change, and we mitigated the immediate Gemini failure mode by encoding the same guidance directly in the advisor's chat prompt + by surfacing summaries in `wiki_list_by_type` (see fixes A+B applied 2026-05-04). The wiki-side addition would let Claude CLI benefit too, and would centralise the guidance in one canonical spot — but it's not blocking.

**When to do it:** next time we're in `g2p-wiki/` for unrelated work, or if we add new agent integrations beyond the advisor (Codex, GPTs, custom MCP server).

### 9. Evaluate `exceljs` as a replacement for `xlsx` (SheetJS)

**What this is.** `src/lib/services/docExtract.ts` uses the `xlsx` package (SheetJS community edition) to parse uploaded `.xlsx` / `.xls` / `.csv` files into plain text for the extraction LLM. The package has a published prototype-pollution advisory (CVE-2023-30533, CVE-2024-22363) flagged at `npm install` time.

**Why this is not blocking now.** The vulnerability requires an attacker-controlled workbook to be parsed AND for the resulting object graph to be passed back into a function that walks `__proto__` keys unsafely. Our path doesn't do that — we call `XLSX.utils.sheet_to_csv()` and feed the resulting string into the LLM prompt. The object graph never re-enters our app logic. Plus, uploads are scoped to an authenticated user's own project, not arbitrary internet input. The realistic risk surface is small.

**Why park it as a TODO.** `exceljs` is the standard hardened alternative — actively maintained, no known critical advisories, similar API for the read-only path we use. Switching is a 30-line change in `docExtract.ts`. Worth doing when there's a quiet half-hour, just so `npm audit` is clean.

**When to do it:** during a future dependency-hardening pass, or sooner if `xlsx` produces a parsing bug that `exceljs` would have handled differently.

## Tech stack (v0.1)

- Next.js 14 (App Router) + TypeScript
- Tailwind CSS with OpenG2P brand colours and Roboto / Roboto Slab fonts (per [`branding/guidelines.txt`](../branding/guidelines.txt))
- Postgres (via `pg`)
- OpenAI SDK
- SSE streaming for chat / phase walkthrough
- Wiki: read directly from filesystem (no embedding, no RAG)

## Project layout

```
g2p-advisor-v2/
├── README.md
├── package.json
├── tsconfig.json
├── next.config.ts
├── tailwind.config.ts
├── postcss.config.mjs
├── .env.example
├── public/
│   └── logos/                  # OpenG2P horizontal & vertical logos (SVG)
├── docker/
│   └── docker-compose.yml      # Postgres for local dev
├── migrations/
│   └── 0001_init.sql           # users, projects, project_messages, chat_messages, phase_reports
├── scripts/
│   └── migrate.ts              # idempotent migration runner
└── src/
    ├── app/
    │   ├── layout.tsx
    │   ├── globals.css         # Tailwind + brand variables
    │   ├── page.tsx            # → redirect to /projects
    │   ├── chat/page.tsx       # Chat mode
    │   ├── projects/
    │   │   ├── page.tsx        # Project list (sidebar + empty state)
    │   │   └── [id]/
    │   │       ├── page.tsx    # Project view
    │   │       └── ProjectView.tsx
    │   └── api/
    │       ├── projects/
    │       │   ├── route.ts    # GET list, POST create
    │       │   └── [id]/
    │       │       ├── route.ts          # GET, DELETE
    │       │       └── messages/route.ts # GET history, POST (SSE streaming)
    │       └── chat/route.ts             # GET history, POST (SSE streaming)
    ├── components/
    │   ├── Logo.tsx
    │   ├── Header.tsx
    │   ├── ModeToggle.tsx
    │   ├── ProjectSidebar.tsx
    │   ├── PhaseStrip.tsx
    │   ├── ChatBox.tsx          # generic streaming chat (used by both modes)
    │   └── WorkingCasePanel.tsx
    └── lib/
        ├── db.ts                # pg pool
        ├── auth.ts              # mock auth
        ├── openai.ts            # OpenAI client
        ├── types.ts             # shared DTOs + StreamChunk
        ├── wiki/
        │   ├── reader.ts        # filesystem reader for g2p-wiki
        │   └── playbook.ts      # parse playbook → Discovery items
        ├── prompts/
        │   ├── chat.ts          # chat-mode system prompt
        │   └── phase1.ts        # phase 1 walkthrough system prompt
        └── services/
            ├── projects.ts
            ├── messages.ts
            └── phase1.ts        # phase 1 SSE turn orchestration
```
