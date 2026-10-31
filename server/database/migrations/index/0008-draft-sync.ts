import type { Migration } from '../../migrator'
export default {
  id: '0008_draft_sync',
  steps: [
    {
      sql: `
 ALTER TABLE mail_drafts ADD COLUMN remote_revision INTEGER NOT NULL DEFAULT 0;
 ALTER TABLE mail_drafts ADD COLUMN warning TEXT;
`,
    },
  ],
} satisfies Migration
