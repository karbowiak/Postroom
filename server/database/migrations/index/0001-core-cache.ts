import type { Migration } from '../../migrator'
export default {
  id: '0001_core_cache',
  foreignKeysOff: true,
  legacyVersion: { table: 'schema_version', maximum: 2 },
  steps: [
    {
      sql: `
    CREATE TABLE IF NOT EXISTS mailboxes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      uid_validity TEXT NOT NULL DEFAULT '', last_uid INTEGER NOT NULL DEFAULT 0,
      remote_count INTEGER NOT NULL DEFAULT 0, synced_at TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
      uid INTEGER NOT NULL, message_id TEXT, subject TEXT NOT NULL DEFAULT '',
      sender TEXT NOT NULL DEFAULT '', recipients TEXT NOT NULL DEFAULT '',
      date TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', snippet TEXT NOT NULL DEFAULT '',
      flags TEXT NOT NULL DEFAULT '[]', attachments TEXT NOT NULL DEFAULT '[]',
      content_hash TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
      indexed_at TEXT NOT NULL, UNIQUE(mailbox_id, uid)
    );
    CREATE INDEX IF NOT EXISTS messages_date ON messages(date DESC, id DESC);
    CREATE INDEX IF NOT EXISTS messages_message_id ON messages(message_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      subject, sender, recipients, text, content='messages', content_rowid='id',
      tokenize='unicode61 remove_diacritics 2', prefix='2 3 4'
    );
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid,subject,sender,recipients,text) VALUES(new.id,new.subject,new.sender,new.recipients,new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts,rowid,subject,sender,recipients,text) VALUES('delete',old.id,old.subject,old.sender,old.recipients,old.text);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF subject,sender,recipients,text ON messages BEGIN
      INSERT INTO messages_fts(messages_fts,rowid,subject,sender,recipients,text) VALUES('delete',old.id,old.subject,old.sender,old.recipients,old.text);
      INSERT INTO messages_fts(rowid,subject,sender,recipients,text) VALUES(new.id,new.subject,new.sender,new.recipients,new.text);
    END;
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, text TEXT NOT NULL, content_hash TEXT NOT NULL,
      embedded_model TEXT, UNIQUE(message_id,ordinal)
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, job_key TEXT NOT NULL UNIQUE, chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
      model TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','retry','failed','done')),
      attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL, lease_until INTEGER,
      lease_token TEXT, error TEXT, created_at INTEGER NOT NULL, completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(state,available_at);
    CREATE TABLE IF NOT EXISTS dav_collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK(kind IN ('calendar','contacts')),
      url TEXT NOT NULL UNIQUE, name TEXT NOT NULL, color TEXT, synced_at TEXT
    );
    CREATE TABLE IF NOT EXISTS dav_objects (
      id INTEGER PRIMARY KEY AUTOINCREMENT, collection_id INTEGER NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
      url TEXT NOT NULL UNIQUE, etag TEXT, data TEXT NOT NULL, search_text TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_runs (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, status TEXT NOT NULL,
      started_at TEXT NOT NULL, finished_at TEXT, processed INTEGER NOT NULL DEFAULT 0,
      detail TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
  `,
    },
    { monotonicIds: ['mailboxes', 'messages', 'chunks', 'jobs', 'dav_collections', 'dav_objects'] },
    { sql: 'DROP TABLE IF EXISTS schema_version' },
  ],
} satisfies Migration
