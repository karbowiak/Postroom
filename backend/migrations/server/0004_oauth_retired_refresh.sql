-- Refresh tokens that a grant's rotation retired, kept until they would have expired. Presenting
-- one again, after a short leeway for a client's concurrent refreshes, means that someone else
-- holds a copy, so the grant is revoked (RFC 9700 §4.14.2).
CREATE TABLE oauth_retired_refresh (
    refresh_digest BLOB PRIMARY KEY NOT NULL CHECK (length(refresh_digest) = 32),
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    retired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX oauth_retired_refresh_grant ON oauth_retired_refresh(grant_id);
CREATE INDEX oauth_retired_refresh_expiry ON oauth_retired_refresh(expires_at);
