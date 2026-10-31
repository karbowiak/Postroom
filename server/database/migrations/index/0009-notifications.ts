import type { Migration } from '../../migrator'
export default {
  id: '0009_notifications',
  steps: [
    {
      sql: `
    CREATE TABLE mail_arrival_baselines(
      mailbox_id INTEGER PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE,
      uid_validity TEXT NOT NULL, last_uid INTEGER NOT NULL
    );
    CREATE TABLE mail_notification_seen(identity TEXT PRIMARY KEY, first_seen_at INTEGER NOT NULL);
    INSERT OR IGNORE INTO mail_notification_seen
      SELECT CASE WHEN trim(coalesce(message_id,''))!='' THEN trim(message_id) ELSE 'hash:'||content_hash END,
        unixepoch()*1000 FROM messages;
    CREATE TABLE mail_arrivals(
      id TEXT PRIMARY KEY, message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE push_deliveries(
      arrival_id TEXT NOT NULL REFERENCES mail_arrivals(id) ON DELETE CASCADE,
      subscription_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL,
      error TEXT, PRIMARY KEY(arrival_id,subscription_id)
    );
    CREATE INDEX push_deliveries_pending ON push_deliveries(state,available_at);
  `,
    },
  ],
} satisfies Migration
