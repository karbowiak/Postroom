-- Scheduled, requested and command-line backups: one row per run, newest last. The scheduler reads
-- when the last one started and how it ended; Settings → System shows the last success, the last
-- failure and the latest runs. Times are Unix milliseconds. `failure` holds a failure's category
-- (logging::Failure), never an error's text.
CREATE TABLE backup_runs (
    id INTEGER PRIMARY KEY,
    trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'requested', 'command')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    outcome TEXT CHECK (outcome IN ('succeeded', 'failed')),
    archive TEXT,
    size INTEGER,
    sha256 TEXT,
    failure TEXT
);
CREATE INDEX backup_runs_outcome ON backup_runs(outcome, id DESC);
