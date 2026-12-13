-- The STATUS a folder's last pass started from (imap::reconcile): its UIDNEXT and message count.
-- While both still match, no message arrived in the folder or left it, so the scheduled check
-- skips the folder until its daily full pass.
ALTER TABLE folders ADD COLUMN uid_next INTEGER CHECK (uid_next BETWEEN 1 AND 4294967295);
ALTER TABLE folders ADD COLUMN status_messages INTEGER CHECK (status_messages >= 0);
