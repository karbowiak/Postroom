import type { Migration } from '../../migrator'
export default {
  id: '0005_mail_rendering',
  steps: [
    {
      sql: `
  CREATE TABLE mail_render_cache (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    html TEXT, sender_address TEXT, inline_images TEXT NOT NULL DEFAULT '{}',
    base_url TEXT, cached_at INTEGER NOT NULL
  );
  CREATE TABLE mail_sender_permissions (
    sender_address TEXT PRIMARY KEY, created_at INTEGER NOT NULL
  );
`,
    },
  ],
} satisfies Migration
