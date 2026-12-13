-- Indexes for the lists and counts the app reads most. A message row holds its whole text, so a
-- check that a small index answers reads no message row.

-- The Attachments filter (mail_api::WITH_ATTACHMENTS) asks whether a copy's message has one.
CREATE INDEX messages_with_attachments ON messages(id) WHERE has_attachments = 1;

-- Messages embedded at a generation, with the cache and size checks every AI count makes: the
-- status bar's embedded chunks (search_ai::index::queue).
CREATE INDEX messages_embedded ON messages(embedded_generation, body_cached, size);
-- The same count's chunks, without reading their text and vectors.
CREATE INDEX embeddings_generation ON embeddings(generation, message_id);

-- Work counts by kind and state: the status bar, Activity and the AI settings.
CREATE INDEX work_kind_state ON work(kind, state);

-- Suggested tags waiting for review: Needs review and its count.
CREATE INDEX message_tags_state ON message_tags(state, message_id);
