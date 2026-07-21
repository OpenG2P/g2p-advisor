-- Preserve feedback when a user clears their chat / project messages.
--
-- answer_feedback denormalises question, answer, retrieval_trace, and model, so
-- a feedback row is self-contained without its source message. The original FKs
-- were ON DELETE CASCADE, which would wipe collected feedback the moment a user
-- clears their conversation. Flip them to SET NULL so "Clear chat" (which deletes
-- chat_messages) keeps the feedback — the gap-pipeline substrate — intact.

ALTER TABLE answer_feedback DROP CONSTRAINT IF EXISTS answer_feedback_chat_message_id_fkey;
ALTER TABLE answer_feedback
  ADD CONSTRAINT answer_feedback_chat_message_id_fkey
  FOREIGN KEY (chat_message_id) REFERENCES chat_messages(id) ON DELETE SET NULL;

ALTER TABLE answer_feedback DROP CONSTRAINT IF EXISTS answer_feedback_project_message_id_fkey;
ALTER TABLE answer_feedback
  ADD CONSTRAINT answer_feedback_project_message_id_fkey
  FOREIGN KEY (project_message_id) REFERENCES project_messages(id) ON DELETE SET NULL;
