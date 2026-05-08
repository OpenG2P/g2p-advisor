-- Phase-scope project chat messages.
--
-- Until now, project_messages was a single thread shared across every phase
-- of the project. With Phase 2's split-panel chat, the Phase 1 walkthrough's
-- stale messages were leaking into Phase 2's context window and confusing
-- the LLM (e.g. continuing Phase 1's Product Feature Discovery questions
-- inside Phase 2 chat).
--
-- Tagging each message with its phase lets the listing endpoint filter
-- per-phase so each phase's chat shows only its own thread.

ALTER TABLE project_messages
  ADD COLUMN IF NOT EXISTS phase INTEGER NOT NULL DEFAULT 1;

-- Existing rows are all assumed to be Phase 1 (Phase 2 chat didn't exist
-- before this migration). The DEFAULT 1 above already handles that.

CREATE INDEX IF NOT EXISTS idx_project_messages_project_phase
  ON project_messages(project_id, phase, id);
