import type { Migration } from '../../migrator'

// Mail lists read one folder newest first; without this index SQLite sorted every message
// in the folder (~50ms for a large Archive) before taking the first page.
export default {
  id: '0010_mail_list_index',
  steps: [
    {
      sql: 'CREATE INDEX IF NOT EXISTS messages_mailbox_date ON messages(mailbox_id, date DESC, id DESC);',
    },
  ],
} satisfies Migration
