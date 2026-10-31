import type { Migration } from '../../migrator'

export default {
  id: '0004_browser_sessions',
  steps: [
    {
      sql: `
    CREATE TABLE browser_sessions(
      session_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
      current_hash TEXT NOT NULL UNIQUE,
      previous_hash TEXT UNIQUE,
      previous_expires_at INTEGER,
      rotated_at INTEGER NOT NULL,
      remembered INTEGER NOT NULL DEFAULT 0 CHECK(remembered IN (0,1))
    );
  `,
    },
  ],
} satisfies Migration
