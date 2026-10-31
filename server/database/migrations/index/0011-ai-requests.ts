import type { Migration } from '../../migrator'

// One row per model call (classification, embeddings, tests), local or remote, so Settings can
// show what was sent where and what it cost. Rows older than 90 days are pruned on insert.
export default {
  id: '0011_ai_requests',
  steps: [
    {
      sql: `
    CREATE TABLE ai_requests(
      id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, purpose TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, items INTEGER NOT NULL DEFAULT 1,
      input_tokens INTEGER, output_tokens INTEGER, cost REAL, duration_ms INTEGER NOT NULL,
      ok INTEGER NOT NULL, error TEXT
    );
    CREATE INDEX ai_requests_created ON ai_requests(created_at);
  `,
    },
  ],
} satisfies Migration
