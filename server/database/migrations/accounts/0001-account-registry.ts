import type { Migration } from '../../migrator'
export default {
  id: '0001_account_registry',
  steps: [
    {
      sql: `
    CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,email TEXT NOT NULL COLLATE NOCASE UNIQUE,database_path TEXT NOT NULL UNIQUE,credentials TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS instance_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,email TEXT NOT NULL,expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS api_tokens(token_hash TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS login_attempts(key TEXT PRIMARY KEY,count INTEGER NOT NULL,resets_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_clients(id TEXT PRIMARY KEY,name TEXT NOT NULL,redirects TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_codes(code_hash TEXT PRIMARY KEY,client_id TEXT NOT NULL,redirect_uri TEXT NOT NULL,challenge TEXT NOT NULL,resource TEXT NOT NULL,expires_at INTEGER NOT NULL,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS oauth_tokens(token_hash TEXT PRIMARY KEY,kind TEXT NOT NULL,client_id TEXT NOT NULL,resource TEXT NOT NULL,grant_id TEXT NOT NULL,expires_at INTEGER NOT NULL,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE);
  `,
    },
  ],
} satisfies Migration
