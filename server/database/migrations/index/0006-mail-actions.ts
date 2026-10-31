import type { Migration } from '../../migrator'
export default {
  id: '0006_mail_actions',
  steps: [
    {
      sql: `
    ALTER TABLE mail_tags ADD COLUMN imap_keyword TEXT;
    CREATE UNIQUE INDEX mail_tags_keyword ON mail_tags(imap_keyword COLLATE NOCASE);
    CREATE TABLE mail_actions (
      id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
      state TEXT NOT NULL, payload TEXT NOT NULL, changes TEXT NOT NULL DEFAULT '[]',
      failures TEXT NOT NULL DEFAULT '[]', error TEXT, created_at INTEGER NOT NULL,
      finished_at INTEGER, undone_by TEXT
    );
    CREATE TABLE mail_keyword_jobs (
      identity TEXT NOT NULL, tag_id INTEGER NOT NULL REFERENCES mail_tags(id) ON DELETE CASCADE,
      state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL, error TEXT, updated_at INTEGER NOT NULL,
      remove_keywords TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(identity,tag_id)
    );
    INSERT INTO mail_keyword_jobs(identity,tag_id,available_at,updated_at)
      SELECT identity,tag_id,unixepoch()*1000,unixepoch()*1000 FROM mail_annotations WHERE state='accepted';
    CREATE TABLE mail_drafts (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL,
      message_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'draft', error TEXT,
      source_message_id INTEGER, remote_uid INTEGER, remote_validity TEXT, remote_folder TEXT,
      sent_message_id INTEGER, send_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `,
    },
  ],
} satisfies Migration
