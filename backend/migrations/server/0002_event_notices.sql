-- Notices that are not about a message, such as an event's alert, carry their text: {"title",
-- "body", "url"}. Null for new mail, whose text comes from the message when it is sent.
ALTER TABLE push_deliveries ADD COLUMN notice TEXT CHECK (notice IS NULL OR json_valid(notice));
