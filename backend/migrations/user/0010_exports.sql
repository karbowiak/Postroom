-- The user's data export (src/export.rs): while it is built, once it is ready to download, or what
-- is left of one that failed or expired. Its archive is users/<id>/exports/<export id>.zip.sealed,
-- encrypted with a key of its own. `wrapped_key` holds that key, wrapped with a key derived from
-- the master key for this user and export; it goes with the file when the export fails, expires
-- or is deleted. Times are Unix milliseconds.
CREATE TABLE exports (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
    user_id INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('building', 'ready', 'failed', 'expired')),
    job_id INTEGER,
    wrapped_key BLOB,
    phase TEXT CHECK (phase IN ('mail', 'calendars', 'contacts', 'finishing')),
    progress_done INTEGER NOT NULL DEFAULT 0,
    progress_total INTEGER NOT NULL DEFAULT 0,
    size INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    expires_at INTEGER NOT NULL,
    downloaded_at INTEGER,
    CHECK (state IN ('building', 'ready') OR wrapped_key IS NULL)
);

-- One export per user: the database is the user's.
CREATE UNIQUE INDEX exports_user ON exports(user_id);
