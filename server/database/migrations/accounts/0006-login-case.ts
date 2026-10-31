import type { Migration } from '../../migrator'
export default {
  id: '0006_login_case',
  steps: [
    {
      sql: `DROP INDEX accounts_server_email;
    CREATE UNIQUE INDEX accounts_server_email ON accounts(server_key,email COLLATE BINARY);`,
    },
  ],
} satisfies Migration
