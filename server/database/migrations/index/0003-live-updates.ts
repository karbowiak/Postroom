import type { Migration } from '../../migrator'
export default {
  id: '0003_live_updates',
  steps: [
    { addColumn: { table: 'mailboxes', name: 'delimiter', definition: "TEXT NOT NULL DEFAULT '/'" } },
    { addColumn: { table: 'mailboxes', name: 'selectable', definition: 'INTEGER NOT NULL DEFAULT 1' } },
    { addColumn: { table: 'mailboxes', name: 'special_use', definition: 'TEXT' } },
    {
      sql: `CREATE TABLE IF NOT EXISTS live_events(id INTEGER PRIMARY KEY AUTOINCREMENT,topic TEXT NOT NULL,payload TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS connection_state(folder TEXT PRIMARY KEY,state TEXT NOT NULL,connected_at TEXT,last_event_at TEXT,error TEXT,updated_at INTEGER NOT NULL);
  `,
    },
  ],
} satisfies Migration
