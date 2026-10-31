import type { Migration } from '../../migrator'
export default {
  id: '0007_draft_attachments',
  steps: [
    {
      sql: `
  CREATE TABLE mail_draft_attachments (
    id TEXT PRIMARY KEY, draft_id TEXT NOT NULL REFERENCES mail_drafts(id) ON DELETE CASCADE,
    filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL,
    data BLOB NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE INDEX mail_draft_files ON mail_draft_attachments(draft_id);
`,
    },
  ],
} satisfies Migration
