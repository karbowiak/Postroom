import type { Migration } from '../../migrator'
export default {
  id: '0005_server_identities',
  foreignKeysOff: true,
  steps: [
    {
      sql: `
    CREATE TABLE accounts_new(
      id TEXT PRIMARY KEY,email TEXT NOT NULL COLLATE NOCASE,
      database_path TEXT NOT NULL UNIQUE,credentials TEXT NOT NULL,created_at INTEGER NOT NULL,
      server_key TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO accounts_new(id,email,database_path,credentials,created_at)
      SELECT id,email,database_path,credentials,created_at FROM accounts;
    DROP TABLE accounts;
    ALTER TABLE accounts_new RENAME TO accounts;
    CREATE UNIQUE INDEX accounts_server_email ON accounts(server_key,email);
  `,
    },
  ],
} satisfies Migration
