-- The draft revision at which each file was uploaded. A save deletes an upload that its
-- attachmentIds leave out only when the upload is older than the saved revision, so an upload
-- that finishes during an autosave stays for the client to add (outbox::drafts::save).
-- Existing uploads get 0, which is older than every draft revision: the next save that leaves
-- one out deletes it.
ALTER TABLE draft_attachments ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
