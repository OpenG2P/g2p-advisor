-- Per-answer feedback + retrieval trace — the raw substrate for the gap pipeline.
--
-- Every assistant answer (chat or project mode) can be rated 👍/👎 and annotated
-- with a "suggest an improvement" note. The retrieval trace is captured at answer
-- time so triage can tell a retrieval-miss (page never ranked) from a synthesis-miss
-- (page fetched but its content unused) from a doc-gap — WITHOUT re-running the query.
-- That distinction is exactly what the SPAR "banks can update FA" case turned on.
--
-- This is operational state (advisor Postgres), not the wiki. The durable gap
-- records are EXPORTED from this table into the wiki elicit gap-ledger, where they
-- join persona-elicitation and taxonomy-scan gaps and get triaged to a sink
-- (source-fix / synthesis-fix / lesson). See g2p-wiki tools/src/elicit/gapRecord.ts.

CREATE TABLE IF NOT EXISTS answer_feedback (
  id                  BIGSERIAL PRIMARY KEY,
  user_id             TEXT REFERENCES users(id) ON DELETE SET NULL,
  mode                TEXT NOT NULL,                        -- chat | project

  -- The message this rates. Chat and project messages live in separate tables,
  -- so exactly one of these is set. ON DELETE CASCADE keeps feedback in step
  -- with its message; question/answer are denormalised below so an exported
  -- gap record stays self-contained even after messages are pruned.
  chat_message_id     BIGINT REFERENCES chat_messages(id)    ON DELETE CASCADE,
  project_message_id  BIGINT REFERENCES project_messages(id) ON DELETE CASCADE,

  question            TEXT NOT NULL,                        -- the user turn that prompted the answer
  answer              TEXT NOT NULL,                        -- the assistant answer being rated

  rating              SMALLINT,                             -- +1 helpful | -1 not helpful | NULL = note-only
  note                TEXT,                                 -- "suggest an improvement" free text

  persona             TEXT,                                 -- evaluator|developer|implementer|operator|NULL
  model               TEXT,                                 -- model slug that produced the answer

  -- retrieval_trace: [{ "slug": "...", "score": 0.03, "fetched": true }, ...]
  -- Which wiki pages ranked for this answer and whether the model opened each.
  retrieval_trace     JSONB NOT NULL DEFAULT '[]'::jsonb,

  -- Triage output — NULL until a human/AI classifies the gap.
  sink                TEXT,                                 -- source-fix|synthesis-fix|lesson|not-a-gap
  status              TEXT NOT NULL DEFAULT 'open',         -- open|triaged|in-progress|resolved|not-applicable

  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT answer_feedback_one_message CHECK (
    (chat_message_id IS NOT NULL)::int + (project_message_id IS NOT NULL)::int <= 1
  ),
  CONSTRAINT answer_feedback_rating_range CHECK (rating IS NULL OR rating IN (-1, 1))
);

-- Triage queue scans: open negative/noted feedback first.
CREATE INDEX IF NOT EXISTS idx_answer_feedback_status  ON answer_feedback(status);
CREATE INDEX IF NOT EXISTS idx_answer_feedback_rating  ON answer_feedback(rating);
CREATE INDEX IF NOT EXISTS idx_answer_feedback_persona ON answer_feedback(persona);
