-- Each message's conversation, named by its root's Message-ID (mail_conversation). Sync sets it for
-- new mail; this fills it for the mail already stored.
ALTER TABLE messages ADD COLUMN conversation TEXT;

-- The first References entry names the oldest message, else the parent it answers, else itself.
-- Stored Message-IDs have no angle brackets; References keeps the raw header.
UPDATE messages SET conversation = coalesce(
    (SELECT CASE WHEN instr(r, '<') > 0 AND instr(r, '>') > instr(r, '<') + 1
                 THEN substr(r, instr(r, '<') + 1, instr(r, '>') - instr(r, '<') - 1) END
     FROM (SELECT json_extract(headers, '$.references[0]') AS r)),
    nullif(trim(in_reply_to), ''),
    nullif(trim(message_id), ''));

CREATE INDEX messages_conversation ON messages(conversation) WHERE conversation IS NOT NULL;

-- A root that is itself a message whose conversation began earlier joins that conversation:
-- follow each root through the stored messages, up to 32 steps, and keep the last one reached.
WITH RECURSIVE climb(id, root, depth) AS (
    SELECT id, conversation, 0 FROM messages WHERE conversation IS NOT NULL
    UNION ALL
    SELECT climb.id, parent.conversation, climb.depth + 1
    FROM climb JOIN messages parent ON parent.message_id = climb.root
    WHERE parent.conversation IS NOT NULL AND parent.conversation <> climb.root AND climb.depth < 32
), resolved AS (
    SELECT id, root, row_number() OVER (PARTITION BY id ORDER BY depth DESC) AS last
    FROM climb WHERE depth > 0
)
UPDATE messages SET conversation = resolved.root
FROM resolved WHERE resolved.id = messages.id AND resolved.last = 1;
