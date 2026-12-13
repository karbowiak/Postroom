-- AI tagging and highlights run on Inbox mail only, as it arrives there or moves there. A first
-- import queued both for every message; drop what is still queued for mail with no Inbox copy.
DELETE FROM work
WHERE kind IN ('classify', 'highlight') AND state = 'queued'
  AND NOT EXISTS (
    SELECT 1 FROM placements p JOIN folders f ON f.id = p.folder_id
    WHERE p.message_id = CAST(substr(work.target, 9) AS INTEGER)
      AND f.uid_validity = p.uid_validity AND f.selectable = 1
      AND p.draft = 0 AND p.deleted = 0 AND p.junk = 0
      AND coalesce(f.role_override, f.role, lower(f.path)) = 'inbox'
  );
