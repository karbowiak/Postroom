-- One user's database: their accounts, configuration, mail, calendars and contacts. The file is the
-- user, so no table carries a user id. Tables whose ids are referenced from queued work, journals,
-- sealed secrets or client cursors use AUTOINCREMENT, so a deleted row's id is never reused.

---------------------------------------------------------------------------------------------------
-- Configuration and accounts

-- Settings as dotted keys ('ai.tagging.model'). Values are JSON scalars; a missing key is the
-- default, which lives in Rust with the typed struct for its area.
CREATE TABLE configuration (
    key TEXT PRIMARY KEY NOT NULL CHECK (key GLOB '[a-z]*.[a-z]*'),
    value TEXT NOT NULL CHECK (json_valid(value)),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
) WITHOUT ROWID;

-- Every connected service. A Nextcloud account or a provider group is the parent of the services
-- under it. Secrets are sealed per user and per row ('account:<id>', 'account-smtp:<id>').
CREATE TABLE accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL CHECK (type IN ('mail', 'caldav', 'carddav', 'nextcloud', 'group')),
    parent_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    provider TEXT,                       -- a preset (icloud, fastmail, …), or NULL for manual setup
    email TEXT,                          -- mail
    url TEXT,                            -- caldav, carddav, nextcloud
    host TEXT,
    port INTEGER CHECK (port BETWEEN 1 AND 65535),
    security TEXT CHECK (security IN ('tls', 'starttls')),
    username TEXT,
    secret BLOB,
    smtp_host TEXT,
    smtp_port INTEGER CHECK (smtp_port BETWEEN 1 AND 65535),
    smtp_security TEXT CHECK (smtp_security IN ('tls', 'starttls')),
    smtp_username TEXT,
    smtp_secret BLOB,
    keyword_mirroring INTEGER NOT NULL DEFAULT 0 CHECK (keyword_mirroring IN (0, 1)),
    sync_interval_seconds INTEGER CHECK (sync_interval_seconds BETWEEN 60 AND 86400),
    next_sync_at INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER,
    last_synced_at INTEGER,
    last_error TEXT,
    idle_state TEXT CHECK (idle_state IN ('idle', 'polling', 'disconnected')),
    idle_checked_at INTEGER,
    -- Authentication-report reporter for this mail account.
    reporter_accepted TEXT,
    reporter_pinned TEXT,
    reporter_pin_expires_at INTEGER,
    reporter_history INTEGER NOT NULL DEFAULT 0 CHECK (reporter_history IN (0, 1)),
    -- Bumped when the login or server changes, fencing work queued for the old one.
    generation INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    CHECK ((reporter_pinned IS NULL) = (reporter_pin_expires_at IS NULL))
);
CREATE UNIQUE INDEX accounts_mail_login ON accounts(host, port, username) WHERE type='mail';
CREATE INDEX accounts_parent ON accounts(parent_id);
CREATE INDEX accounts_due ON accounts(next_sync_at, id);

-- A new login must earn trust independently of its predecessor's reporter.
CREATE TRIGGER reporter_generation AFTER UPDATE OF generation ON accounts
WHEN old.generation<>new.generation AND new.type='mail' BEGIN
    UPDATE accounts SET reporter_accepted=NULL,reporter_pinned=NULL,reporter_pin_expires_at=NULL,
                        reporter_history=0 WHERE id=new.id;
END;

CREATE TABLE reporter_observations (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    digest TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    sender TEXT,
    reporter TEXT,
    imported INTEGER NOT NULL DEFAULT 0 CHECK (imported IN (0, 1)),
    PRIMARY KEY (account_id, generation, digest)
) WITHOUT ROWID;

-- OpenPGP public keys imported for signature checks, with the addresses linked to each.
CREATE TABLE public_keys (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) IN (40, 64) AND fingerprint NOT GLOB '*[^0-9a-f]*'),
    key BLOB NOT NULL CHECK (length(key) BETWEEN 1 AND 65536),
    emails TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(emails) AND json_type(emails) = 'array'),
    imported_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (account_id, fingerprint)
) WITHOUT ROWID;

-- Senders whose remote content (images, fonts) may load.
CREATE TABLE allowed_senders (
    address TEXT PRIMARY KEY NOT NULL COLLATE NOCASE,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
) WITHOUT ROWID;

---------------------------------------------------------------------------------------------------
-- Mail

CREATE TABLE folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    path TEXT NOT NULL,                  -- the IMAP wire name
    name TEXT NOT NULL,                  -- decoded for display
    delimiter TEXT,
    selectable INTEGER NOT NULL DEFAULT 1 CHECK (selectable IN (0, 1)),
    special_use TEXT,
    role TEXT CHECK (role IN ('inbox', 'sent', 'drafts', 'junk', 'trash', 'archive', 'outbox')),
    role_override TEXT CHECK (role_override IN ('inbox', 'sent', 'drafts', 'junk', 'trash', 'archive', 'outbox', 'none')),
    uid_validity INTEGER CHECK (uid_validity BETWEEN 1 AND 4294967295),
    highest_modseq INTEGER,
    message_count INTEGER NOT NULL DEFAULT 0,
    arrival_high_uid INTEGER CHECK (arrival_high_uid BETWEEN 0 AND 4294967295),
    synced_at INTEGER,
    full_synced_at INTEGER,
    UNIQUE (account_id, path)
);
CREATE INDEX folders_role ON folders(account_id, role);

-- One logical message, shared by its copies in every folder. identity is the SHA-256 of the raw
-- source, or 'header:<size>:<sha256>' when only the header block is cached, so the same bytes in
-- two folders are one row. A message whose last copy disappears is marked orphaned and removed
-- by cron after a grace period, so a move another client made keeps its tags and embeddings.
CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity TEXT NOT NULL UNIQUE,
    message_id TEXT,                     -- the Message-ID header, without angle brackets
    in_reply_to TEXT,
    subject TEXT NOT NULL DEFAULT '',
    from_name TEXT NOT NULL DEFAULT '',
    from_address TEXT NOT NULL DEFAULT '',
    sent_at INTEGER,
    size INTEGER NOT NULL,
    snippet TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    has_attachments INTEGER NOT NULL DEFAULT 0 CHECK (has_attachments IN (0, 1)),
    body_cached INTEGER NOT NULL DEFAULT 0 CHECK (body_cached IN (0, 1)),
    smtp_trace INTEGER NOT NULL DEFAULT 0 CHECK (smtp_trace IN (0, 1)),   -- has a Received header
    -- Header fields without a column, as {"name": ["value", …]}.
    headers TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(headers) AND json_type(headers) = 'object'),
    arrived_at INTEGER NOT NULL DEFAULT (unixepoch()),
    orphaned_at INTEGER,
    -- The configuration generation that last tagged or embedded this message.
    classified_generation INTEGER,
    embedded_generation INTEGER
);
CREATE INDEX messages_sent ON messages(sent_at DESC, id DESC);
CREATE INDEX messages_message_id ON messages(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX messages_from ON messages(from_address COLLATE NOCASE);
CREATE INDEX messages_orphaned ON messages(orphaned_at) WHERE orphaned_at IS NOT NULL;

CREATE TABLE message_addresses (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('to', 'cc', 'bcc', 'reply_to')),
    position INTEGER NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL,
    PRIMARY KEY (message_id, role, position)
) WITHOUT ROWID;
CREATE INDEX message_addresses_address ON message_addresses(address COLLATE NOCASE);

CREATE TABLE message_sources (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    raw BLOB NOT NULL CHECK (length(raw) <= 10485760)
);

CREATE TABLE attachments (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    part INTEGER NOT NULL,
    filename TEXT,
    content_type TEXT NOT NULL,
    content_id TEXT,
    inline INTEGER NOT NULL CHECK (inline IN (0, 1)),
    data BLOB NOT NULL,
    PRIMARY KEY (message_id, part)
);

-- A copy of a message in a folder, with the server's flags for that copy. sent_at repeats the
-- message's date so a folder lists in date order from one index.
CREATE TABLE placements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    uid_validity INTEGER NOT NULL CHECK (uid_validity BETWEEN 1 AND 4294967295),
    uid INTEGER NOT NULL CHECK (uid BETWEEN 1 AND 4294967295),
    seen INTEGER NOT NULL DEFAULT 0 CHECK (seen IN (0, 1)),
    flagged INTEGER NOT NULL DEFAULT 0 CHECK (flagged IN (0, 1)),
    answered INTEGER NOT NULL DEFAULT 0 CHECK (answered IN (0, 1)),
    draft INTEGER NOT NULL DEFAULT 0 CHECK (draft IN (0, 1)),
    deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
    junk INTEGER NOT NULL DEFAULT 0 CHECK (junk IN (0, 1)),
    -- Other server keywords, as a JSON array of strings.
    keywords TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(keywords) AND json_type(keywords) = 'array'),
    sent_at INTEGER,
    -- Bumped on every change; actions check it before writing to the server.
    revision INTEGER NOT NULL DEFAULT 0,
    UNIQUE (folder_id, uid_validity, uid)
);
CREATE INDEX placements_folder_recent ON placements(folder_id, sent_at DESC, id DESC);
CREATE INDEX placements_message ON placements(message_id);
CREATE INDEX placements_unread ON placements(folder_id) WHERE seen = 0;

-- Full-text search over subject, sender, recipients and text, kept by the mail store in the
-- transaction that writes the message.
CREATE VIRTUAL TABLE message_search USING fts5(
    subject, sender, recipients, text, content = '', contentless_delete = 1
);

CREATE TRIGGER message_search_removed AFTER DELETE ON messages BEGIN
    DELETE FROM message_search WHERE rowid = old.id;
END;

CREATE TABLE tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    color TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    bundle INTEGER NOT NULL DEFAULT 0 CHECK (bundle IN (0, 1)),
    position INTEGER NOT NULL DEFAULT 0,
    -- The IMAP keyword this tag is written as, when keyword mirroring is on.
    mirror_keyword TEXT COLLATE NOCASE UNIQUE
);

CREATE TABLE message_tags (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('manual', 'ai')),
    state TEXT NOT NULL CHECK (state IN ('accepted', 'suggested', 'rejected')),
    model TEXT,
    score REAL CHECK (score BETWEEN 0 AND 1),
    reason TEXT,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (message_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX message_tags_tag ON message_tags(tag_id, state);

-- Semantic search vectors: a long message is split into chunks.
CREATE TABLE embeddings (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    chunk INTEGER NOT NULL,
    text TEXT NOT NULL,
    vector BLOB NOT NULL CHECK (length(vector) > 0 AND length(vector) % 4 = 0),
    generation INTEGER NOT NULL,
    PRIMARY KEY (message_id, chunk)
);

-- The fact an Inbox card shows: facts found locally, and the model's pick when enabled.
CREATE TABLE highlights (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    extractor_revision INTEGER NOT NULL DEFAULT 0,
    facts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(facts) AND json_type(facts) = 'array'),
    model_generation INTEGER,
    model_facts TEXT CHECK (model_facts IS NULL OR json_valid(model_facts)),
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER
);
CREATE INDEX highlights_pending ON highlights(extractor_revision, message_id);

-- Every request to an AI model: tagging, embeddings, highlights, tests and searches.
CREATE TABLE ai_requests (
    id INTEGER PRIMARY KEY,
    purpose TEXT NOT NULL CHECK (purpose IN ('classify', 'embed', 'search', 'extract', 'test')),
    provider TEXT NOT NULL CHECK (provider IN ('ollama', 'openai')),
    model TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    items INTEGER NOT NULL DEFAULT 1,
    input_tokens INTEGER CHECK (input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens >= 0),
    cost REAL CHECK (cost >= 0),
    ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX ai_requests_time ON ai_requests(created_at);

---------------------------------------------------------------------------------------------------
-- Drafts, outgoing mail and changes to mail

-- A draft, and the outgoing message it becomes. The mirrored copy in the account's Drafts folder
-- and the message a reply answers are columns of the draft.
CREATE TABLE drafts (
    id TEXT PRIMARY KEY NOT NULL,
    account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    fields TEXT NOT NULL CHECK (json_valid(fields)),   -- to, cc, bcc, subject, text, references
    message_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL DEFAULT 'draft'
        CHECK (state IN ('draft', 'queued', 'sending', 'uncertain', 'sent-unfiled', 'sent', 'discarded')),
    error TEXT,
    warning TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    send_at INTEGER,
    dispatch_id TEXT,
    sender TEXT,
    account_generation INTEGER,
    sent_folder TEXT,
    lease_id TEXT,
    lease_until INTEGER,
    file_at INTEGER,
    file_attempts INTEGER NOT NULL DEFAULT 0,
    append_unconfirmed INTEGER NOT NULL DEFAULT 0 CHECK (append_unconfirmed IN (0, 1)),
    -- The prior verified copy stays until its replacement has been confirmed.
    mirror_previous TEXT CHECK (mirror_previous IS NULL OR json_valid(mirror_previous)),
    mirror_token TEXT UNIQUE,
    mirror_generation INTEGER,
    mirror_folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
    mirror_uid_validity INTEGER,
    mirror_uid INTEGER,
    mirror_revision INTEGER,
    mirror_phase TEXT CHECK (mirror_phase IN ('ready', 'append-pending', 'confirmed')),
    reply_placement_id INTEGER REFERENCES placements(id) ON DELETE SET NULL,
    reply_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    reply_generation INTEGER,
    reply_due_at INTEGER
);
CREATE INDEX drafts_reply ON drafts(reply_due_at) WHERE reply_due_at IS NOT NULL;
CREATE INDEX drafts_updated ON drafts(updated_at DESC, id);
CREATE INDEX drafts_send ON drafts(send_at) WHERE state = 'queued';
CREATE INDEX drafts_sending ON drafts(lease_until) WHERE state = 'sending';
CREATE INDEX drafts_file ON drafts(file_at) WHERE state = 'sent-unfiled';

CREATE TABLE draft_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    data BLOB NOT NULL
);
CREATE INDEX draft_attachments_draft ON draft_attachments(draft_id);

-- One journal for every change Postroom makes on a mail server: message actions (read, flag,
-- move, archive…), cross-account transfers, archive triage and folder operations. type-specific
-- detail lives in payload.
CREATE TABLE actions (
    id TEXT PRIMARY KEY NOT NULL,
    request_id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK (type IN ('message', 'transfer', 'triage', 'triage-batch', 'folder', 'flags')),
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    state TEXT NOT NULL DEFAULT 'running'
        CHECK (state IN ('running', 'done', 'partial', 'failed', 'uncertain', 'unchanged')),
    undo_of TEXT REFERENCES actions(id),
    error TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    finished_at INTEGER
);
CREATE INDEX actions_recent ON actions(created_at);
CREATE INDEX actions_open ON actions(expires_at) WHERE finished_at IS NULL;

CREATE TABLE action_items (
    action_id TEXT NOT NULL REFERENCES actions(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    placement_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    after_revision INTEGER,
    account_generation INTEGER NOT NULL,
    source_path TEXT NOT NULL,
    account_id INTEGER NOT NULL,
    folder_id INTEGER NOT NULL,
    uid_validity INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'writing', 'done', 'failed', 'uncertain', 'skipped')),
    before TEXT CHECK (before IS NULL OR json_valid(before)),
    after TEXT CHECK (after IS NULL OR json_valid(after)),
    detail TEXT CHECK (detail IS NULL OR json_valid(detail)),   -- transfer phase and places
    error TEXT,
    PRIMARY KEY (action_id, position),
    UNIQUE (action_id, placement_id),
    CHECK (state NOT IN ('failed', 'uncertain') OR error IS NOT NULL)
) WITHOUT ROWID;
CREATE INDEX action_items_active ON action_items(placement_id, state)
    WHERE state IN ('pending', 'writing', 'uncertain');

-- One queue for background work on this user's data: tagging, embedding, highlight extraction,
-- keyword writes, draft mirroring and new-mail notifications. target names what the work is for
-- ('message:42', 'draft:<id>').
CREATE TABLE work (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('classify', 'embed', 'highlight', 'keyword', 'mirror', 'notify')),
    target TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'failed', 'uncertain')),
    generation INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL DEFAULT 0,
    lease TEXT,
    lease_until INTEGER,
    error TEXT,
    payload TEXT CHECK (payload IS NULL OR json_valid(payload)),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE (kind, target)
);
CREATE INDEX work_due ON work(kind, due_at, id) WHERE state = 'queued';

---------------------------------------------------------------------------------------------------
-- Calendars and contacts

CREATE TABLE collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('calendar', 'address_book')),
    url TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT,
    writable INTEGER NOT NULL DEFAULT 0 CHECK (writable IN (0, 1)),
    sync_token TEXT,
    last_synced_at INTEGER,
    last_error TEXT,
    generation INTEGER NOT NULL DEFAULT 0,
    UNIQUE (account_id, url)
);

CREATE TABLE items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    etag TEXT,
    raw TEXT NOT NULL,
    summary TEXT NOT NULL CHECK (json_valid(summary)),
    search_text TEXT NOT NULL DEFAULT '',
    generation INTEGER NOT NULL DEFAULT 0,
    UNIQUE (collection_id, url)
);
CREATE INDEX items_page ON items(collection_id, id);

-- Geocoded event locations.
CREATE TABLE places (
    query TEXT PRIMARY KEY NOT NULL,
    place TEXT CHECK (place IS NULL OR json_valid(place)),
    fetched_at INTEGER NOT NULL DEFAULT (unixepoch())
) WITHOUT ROWID;

---------------------------------------------------------------------------------------------------
-- Live updates

CREATE TABLE live_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    topic TEXT NOT NULL CHECK (topic IN ('mail', 'connection', 'settings', 'activity', 'sync', 'ai-usage')),
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

-- Folders a connected client is viewing, which the IMAP watcher idles on.
CREATE TABLE folder_watches (
    peer TEXT PRIMARY KEY NOT NULL,
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX folder_watches_expiry ON folder_watches(expires_at);

---------------------------------------------------------------------------------------------------
-- Triggers the database must own

-- A message whose last copy is gone waits as an orphan; a new copy rescues it.
CREATE TRIGGER placement_removed AFTER DELETE ON placements
WHEN NOT EXISTS (SELECT 1 FROM placements WHERE message_id = old.message_id) BEGIN
    UPDATE messages SET orphaned_at = unixepoch() WHERE id = old.message_id;
END;

CREATE TRIGGER placement_added AFTER INSERT ON placements BEGIN
    UPDATE messages SET orphaned_at = NULL WHERE id = new.message_id AND orphaned_at IS NOT NULL;
END;

-- Any change to a copy bumps its revision, so an action reviewed against older state stops.
CREATE TRIGGER placement_revision AFTER UPDATE OF folder_id, uid_validity, uid, seen, flagged,
    answered, draft, deleted, junk, keywords ON placements
WHEN (old.folder_id, old.uid_validity, old.uid, old.seen, old.flagged, old.answered, old.draft,
      old.deleted, old.junk, old.keywords)
  IS NOT (new.folder_id, new.uid_validity, new.uid, new.seen, new.flagged, new.answered,
          new.draft, new.deleted, new.junk, new.keywords) BEGIN
    UPDATE placements SET revision = old.revision + 1 WHERE id = new.id;
END;
