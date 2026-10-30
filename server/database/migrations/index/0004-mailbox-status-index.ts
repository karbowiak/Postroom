import type { Migration } from '../../migrator'
export default {
  id: '0004_mailbox_status_index',
  steps: [
    {
      sql: 'CREATE INDEX IF NOT EXISTS messages_mailbox_flags ON messages(mailbox_id,flags);',
    },
  ],
} satisfies Migration
