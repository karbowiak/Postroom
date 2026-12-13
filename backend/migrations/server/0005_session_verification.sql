-- When the session's user last proved who they are: at sign-in, or with POST /api/account/verify.
-- Sensitive actions need a proof from the last ten minutes. 0 for sessions from before this column.
ALTER TABLE sessions ADD COLUMN verified_at INTEGER NOT NULL DEFAULT 0;
