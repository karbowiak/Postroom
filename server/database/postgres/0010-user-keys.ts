/**
 * Per-user data keys. Each user's secrets (mail, SMTP and groupware passwords, AI keys, the 2FA seed)
 * are sealed with that user's own key, which is itself sealed with the server's master key. A copied
 * database or backup therefore exposes no service password without the master key, and the master key
 * can be rotated by re-sealing one small key per user.
 */
export const userKeysMigration = {
  id: '0010_user_keys',
  sql: /*sql*/ `
 ALTER TABLE auth.accounts ADD COLUMN data_key text;
 COMMENT ON COLUMN auth.accounts.data_key IS 'The user''s data key, sealed with a master key (key id inside).';
 `,
} as const
