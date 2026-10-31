import type { Migration } from '../../migrator'
export default {
  id: '0003_web_push',
  steps: [
    {
      sql: `
    CREATE TABLE push_subscriptions(
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      session_hash TEXT NOT NULL, subscription TEXT NOT NULL,
      preview INTEGER NOT NULL DEFAULT 0, always_notify INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      last_delivered_at INTEGER, last_error TEXT
    );
    CREATE INDEX push_subscriptions_account ON push_subscriptions(account_id);
  `,
    },
  ],
} satisfies Migration
