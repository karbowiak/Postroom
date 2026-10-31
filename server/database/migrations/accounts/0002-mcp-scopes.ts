import type { Migration } from '../../migrator'
export default {
  id: '0002_mcp_scopes',
  steps: [
    {
      sql: `
    ALTER TABLE api_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT 'mail.read calendar.read contacts.read';
    ALTER TABLE oauth_codes ADD COLUMN scopes TEXT NOT NULL DEFAULT 'mail.read calendar.read contacts.read';
    ALTER TABLE oauth_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT 'mail.read calendar.read contacts.read';
  `,
    },
  ],
} satisfies Migration
