-- The server database: who can sign in and how, and what the server does for them. River creates
-- its own queue tables (river_*) before this migration runs. Everything a user owns lives in their
-- own database file.

CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    password_hash TEXT NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
    password_changed_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    disabled_at INTEGER,
    -- The WebAuthn user handle for passkeys.
    passkey_handle TEXT UNIQUE CHECK (length(passkey_handle) = 36),
    -- Two-step sign-in with an authenticator app. The secret is sealed with the master key.
    totp_secret BLOB,
    totp_enabled_at INTEGER,
    totp_last_step INTEGER,
    totp_setup_session_id TEXT,
    totp_setup_expires_at INTEGER,
    mcp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mcp_enabled IN (0, 1)),
    -- Set when the user asked for their account to be deleted; a job finishes it.
    purge_requested_at INTEGER,
    -- The session whose sign-in still waits for its first mail sync.
    pending_sign_in_session TEXT,
    -- Changes whenever push delivery activity changes, for the Activity page.
    activity_stamp BLOB,
    CHECK ((totp_setup_session_id IS NULL) = (totp_setup_expires_at IS NULL)),
    CHECK ((totp_enabled_at IS NULL) = (totp_last_step IS NULL)),
    CHECK (totp_setup_session_id IS NULL OR totp_enabled_at IS NULL),
    CHECK ((totp_secret IS NOT NULL) = (totp_enabled_at IS NOT NULL OR totp_setup_session_id IS NOT NULL))
);

-- Server-wide settings in one row.
CREATE TABLE server_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    signup TEXT NOT NULL DEFAULT 'invite' CHECK (signup IN ('invite', 'open')),
    vapid_public_key TEXT,
    vapid_private_key BLOB,
    CHECK ((vapid_public_key IS NULL) = (vapid_private_key IS NULL))
);
INSERT INTO server_settings (id) VALUES (1);

CREATE TABLE sessions (
    id TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_digest BLOB NOT NULL UNIQUE CHECK (length(token_digest) = 32),
    previous_digest BLOB UNIQUE CHECK (length(previous_digest) = 32),
    previous_expires_at INTEGER,
    rotation_nonce BLOB CHECK (length(rotation_nonce) = 32),
    created_at INTEGER NOT NULL,
    rotated_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    user_agent TEXT NOT NULL,
    UNIQUE (id, user_id),
    CHECK ((previous_digest IS NULL) = (previous_expires_at IS NULL)),
    CHECK ((previous_digest IS NULL) = (rotation_nonce IS NULL))
);
CREATE INDEX sessions_user ON sessions(user_id, last_seen_at DESC);
CREATE INDEX sessions_expiry ON sessions(expires_at);

-- A pending enrollment belongs to the session that started it.
CREATE TRIGGER cancel_totp_setup AFTER DELETE ON sessions BEGIN
    UPDATE users SET totp_secret=NULL, totp_setup_session_id=NULL, totp_setup_expires_at=NULL
    WHERE id=old.user_id AND totp_setup_session_id=old.id;
END;

CREATE TABLE passkeys (
    id BLOB PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 1023),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential TEXT NOT NULL,
    name TEXT NOT NULL,
    backed_up INTEGER NOT NULL CHECK (backed_up IN (0, 1)),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
CREATE INDEX passkeys_user ON passkeys(user_id, created_at);

CREATE TABLE recovery_codes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_digest BLOB NOT NULL CHECK (length(code_digest) = 32),
    used_at INTEGER,
    PRIMARY KEY (user_id, code_digest)
) WITHOUT ROWID;

-- Short-lived sign-in state: the second step of a password sign-in, and passkey ceremonies.
CREATE TABLE challenges (
    token_digest BLOB PRIMARY KEY NOT NULL CHECK (length(token_digest) = 32),
    kind TEXT NOT NULL CHECK (kind IN ('two_step', 'passkey')),
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    state TEXT,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    expires_at INTEGER NOT NULL,
    CHECK ((kind='two_step' AND user_id IS NOT NULL AND session_id IS NULL AND state IS NULL)
        OR (kind='passkey' AND state IS NOT NULL))
) WITHOUT ROWID;
CREATE INDEX challenges_expiry ON challenges(expires_at);
CREATE INDEX challenges_user ON challenges(user_id);
CREATE INDEX challenges_session ON challenges(session_id, expires_at) WHERE kind='passkey';

CREATE TABLE invites (
    id TEXT PRIMARY KEY NOT NULL,
    token_digest BLOB NOT NULL UNIQUE CHECK (length(token_digest) = 32),
    email TEXT COLLATE NOCASE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX invites_expiry ON invites(expires_at);

CREATE TABLE password_resets (
    token_digest BLOB PRIMARY KEY NOT NULL CHECK (length(token_digest) = 32),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    clear_two_step INTEGER NOT NULL DEFAULT 0 CHECK (clear_two_step IN (0, 1)),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
) WITHOUT ROWID;
CREATE UNIQUE INDEX password_resets_pending ON password_resets(user_id) WHERE used_at IS NULL;
CREATE INDEX password_resets_expiry ON password_resets(expires_at);

CREATE TABLE rate_limits (
    key BLOB PRIMARY KEY NOT NULL CHECK (length(key) = 32),
    count INTEGER NOT NULL,
    resets_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX rate_limits_expiry ON rate_limits(resets_at);

CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY,
    actor_email TEXT NOT NULL,
    action TEXT NOT NULL,
    target_email TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);
CREATE INDEX audit_log_recent ON audit_log(created_at DESC);

---------------------------------------------------------------------------------------------------
-- MCP and OAuth

CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris)),
    created_at INTEGER NOT NULL
);

CREATE TABLE oauth_codes (
    code_digest BLOB PRIMARY KEY NOT NULL CHECK (length(code_digest) = 32),
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL CHECK (length(challenge) = 43),
    resource TEXT NOT NULL,
    scopes TEXT NOT NULL,
    expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX oauth_codes_expiry ON oauth_codes(expires_at);

CREATE TABLE oauth_grants (
    id TEXT PRIMARY KEY NOT NULL,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    resource TEXT NOT NULL,
    scopes TEXT NOT NULL,
    redirect_host TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    access_digest BLOB NOT NULL UNIQUE CHECK (length(access_digest) = 32),
    access_expires_at INTEGER NOT NULL,
    refresh_digest BLOB NOT NULL UNIQUE CHECK (length(refresh_digest) = 32),
    refresh_expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_grants_user ON oauth_grants(user_id, refresh_expires_at DESC);
CREATE INDEX oauth_grants_expiry ON oauth_grants(refresh_expires_at);

CREATE TABLE personal_tokens (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_digest BLOB NOT NULL UNIQUE CHECK (length(token_digest) = 32),
    scopes TEXT NOT NULL CHECK (length(scopes) BETWEEN 1 AND 128),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);

---------------------------------------------------------------------------------------------------
-- Push notifications

CREATE TABLE push_devices (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 64),
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    transport TEXT NOT NULL CHECK (transport IN ('web', 'unifiedpush', 'fcm', 'desktop')),
    credentials BLOB NOT NULL,
    distributor TEXT CHECK (distributor IS NULL OR distributor = 'ntfy'),
    preview INTEGER NOT NULL CHECK (preview IN (0, 1)),
    always_notify INTEGER NOT NULL CHECK (always_notify IN (0, 1)),
    created_at INTEGER NOT NULL,
    generation TEXT NOT NULL,
    last_delivered_at INTEGER,
    last_error TEXT,
    UNIQUE (id, user_id),
    FOREIGN KEY (session_id, user_id) REFERENCES sessions(id, user_id) ON DELETE CASCADE
);
CREATE INDEX push_devices_user ON push_devices(user_id);

-- Which connections show a device as present, so it is not also notified.
CREATE TABLE push_presence (
    device_id TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL,
    active_until INTEGER NOT NULL,
    PRIMARY KEY (device_id, connection_id)
) WITHOUT ROWID;
CREATE INDEX push_presence_expiry ON push_presence(active_until);

-- Notifications waiting to go out.
CREATE TABLE push_deliveries (
    device_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    notice_id TEXT NOT NULL,
    message_id INTEGER,
    available_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER,
    send_started_at INTEGER,
    retry_generation TEXT,
    finished INTEGER NOT NULL DEFAULT 0 CHECK (finished IN (0, 1)),
    PRIMARY KEY (device_id, notice_id),
    FOREIGN KEY (device_id, user_id) REFERENCES push_devices(id, user_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX push_deliveries_due ON push_deliveries(available_at, expires_at) WHERE finished = 0;

-- What happened to each notification, kept after its device is gone.
CREATE TABLE push_outcomes (
    -- An old retry request must never select a later outcome.
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    notice_id TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN (
        'accepted', 'handed_off', 'suppressed', 'expired', 'revoked',
        'rejected', 'subscription_expired', 'unavailable', 'uncertain', 'deferred'
    )),
    attempts INTEGER NOT NULL,
    generation TEXT,
    recorded_at INTEGER NOT NULL,
    UNIQUE (user_id, device_id, notice_id)
);
CREATE INDEX push_outcomes_recent ON push_outcomes(user_id, recorded_at DESC, id DESC);

-- Presence belongs to the session that reported it.
CREATE TRIGGER push_reset_presence AFTER UPDATE OF session_id ON push_devices
WHEN old.session_id <> new.session_id BEGIN
    DELETE FROM push_presence WHERE device_id = new.id;
END;

-- Activity is published in the user's separate database. A pending stamp survives a crash.
CREATE TRIGGER push_queued AFTER INSERT ON push_deliveries BEGIN
    UPDATE users SET activity_stamp=randomblob(16) WHERE id=new.user_id;
END;
CREATE TRIGGER push_changed AFTER UPDATE OF finished,lease_token ON push_deliveries BEGIN
    UPDATE users SET activity_stamp=randomblob(16) WHERE id=new.user_id;
END;
CREATE TRIGGER push_device_changed AFTER UPDATE OF generation ON push_devices
WHEN old.generation<>new.generation AND EXISTS(SELECT 1 FROM push_deliveries WHERE device_id=new.id) BEGIN
    UPDATE users SET activity_stamp=randomblob(16) WHERE id=new.user_id;
END;
CREATE TRIGGER push_outcome_pruned AFTER DELETE ON push_outcomes WHEN old.outcome<>'deferred' BEGIN
    UPDATE users SET activity_stamp=randomblob(16) WHERE id=old.user_id;
END;

-- A removed device answers for the notifications it still had.
CREATE TRIGGER push_device_removed BEFORE DELETE ON push_devices BEGIN
    UPDATE users SET activity_stamp=randomblob(16) WHERE id=old.user_id
        AND EXISTS(SELECT 1 FROM push_deliveries WHERE device_id=old.id);
    INSERT INTO push_outcomes (user_id, device_id, notice_id, outcome, attempts, recorded_at)
    SELECT d.user_id, d.device_id, d.notice_id,
           CASE WHEN d.send_started_at IS NULL THEN 'revoked' ELSE 'uncertain' END,
           d.attempts, CAST(unixepoch('subsec') * 1000 AS INTEGER)
    FROM push_deliveries d
    WHERE (d.device_id, d.user_id) = (old.id, old.user_id) AND NOT d.finished
      AND EXISTS (SELECT 1 FROM users WHERE id = old.user_id)
    ON CONFLICT (user_id, device_id, notice_id) DO UPDATE SET
        outcome = excluded.outcome, recorded_at = excluded.recorded_at,
        attempts = excluded.attempts, generation = NULL;
END;

---------------------------------------------------------------------------------------------------
-- Background jobs

-- Which user each River job works for, with sync telemetry for IMAP jobs.
CREATE TABLE job_runs (
    job_id INTEGER PRIMARY KEY REFERENCES river_job(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER,
    trigger TEXT CHECK (trigger IN ('scheduled', 'requested', 'idle', 'watch_start')),
    attempt INTEGER,
    claimed_at TEXT,
    finished_at TEXT,
    outcome TEXT CHECK (outcome IN ('succeeded', 'skipped', 'failed', 'cancelled', 'deferred')),
    folders_discovered INTEGER,
    folders_synced INTEGER,
    messages_remote INTEGER,
    messages_imported INTEGER
);
CREATE INDEX job_runs_user ON job_runs(user_id, job_id DESC);

CREATE TABLE maintenance (
    task TEXT PRIMARY KEY NOT NULL,
    completed_at INTEGER NOT NULL
) WITHOUT ROWID;
