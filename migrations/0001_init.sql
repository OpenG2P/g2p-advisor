-- Initial schema for g2p-advisor-v2.
-- Mock-auth phase: users come from Keycloak later; for now we keep a simple table
-- so foreign keys work and we can drop in Keycloak-issued user IDs later.

CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  name         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A project is one implementation effort (e.g., "Country X Health Workers Registry").
-- A user can have many projects. The current_phase advances through the playbook.
CREATE TABLE IF NOT EXISTS projects (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  current_phase   INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'active',          -- active | archived
  -- working_case is a key/value JSONB keyed by Discovery item id (e.g., "country").
  working_case    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);

-- One row per chat message in a project. role = user | assistant | system.
CREATE TABLE IF NOT EXISTS project_messages (
  id           BIGSERIAL PRIMARY KEY,
  project_id   UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role         TEXT NOT NULL,
  content      TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_project_messages_project_id ON project_messages(project_id, id);

-- Chat-mode messages live in a single per-user thread, not project-scoped.
CREATE TABLE IF NOT EXISTS chat_messages (
  id           BIGSERIAL PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         TEXT NOT NULL,
  content      TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_user_id ON chat_messages(user_id, id);

-- Phase reports (Phase 1 Requirements Analysis Report, Phase 2 Build Report, ...).
-- Multiple versions per phase as the implementer requests revisions.
CREATE TABLE IF NOT EXISTS phase_reports (
  id           BIGSERIAL PRIMARY KEY,
  project_id   UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  phase        INTEGER NOT NULL,
  version      INTEGER NOT NULL,
  content      TEXT NOT NULL,
  approved_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_id, phase, version)
);
