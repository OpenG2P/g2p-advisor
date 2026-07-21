-- Store the retrieval trace + model on each assistant message.
--
-- Feedback (answer_feedback, migration 0004) denormalises the trace so a gap
-- record stays self-contained, but the feedback endpoint needs somewhere to
-- read it from when a user clicks 👍/👎 on an already-rendered answer. Storing
-- it on the message row is the cleanest source: the endpoint looks up the
-- message by id and copies trace + model + content into the feedback row.
--
-- retrieval_trace is the same [{slug, score, fetched}] shape used everywhere in
-- the gap pipeline.

ALTER TABLE chat_messages    ADD COLUMN IF NOT EXISTS retrieval_trace JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chat_messages    ADD COLUMN IF NOT EXISTS model           TEXT;

ALTER TABLE project_messages ADD COLUMN IF NOT EXISTS retrieval_trace JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE project_messages ADD COLUMN IF NOT EXISTS model           TEXT;
