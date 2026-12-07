export const mailPublicKeysMigration = {
  id: '0028_mail_public_keys',
  sql: /*sql*/ `
 CREATE TABLE app.mail_public_keys (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   mail_account_id bigint NOT NULL,
   fingerprint text NOT NULL CHECK (fingerprint ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
   public_key bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 1 AND 65536),
   imported_at timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY (account_id,mail_account_id,fingerprint),
   FOREIGN KEY (account_id,mail_account_id) REFERENCES app.mail_accounts(account_id,id) ON DELETE CASCADE
 );
 CREATE TABLE app.mail_public_key_bindings (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   mail_account_id bigint NOT NULL,
   fingerprint text NOT NULL,
   email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
   PRIMARY KEY (account_id,mail_account_id,fingerprint,email),
   FOREIGN KEY (account_id,mail_account_id,fingerprint)
     REFERENCES app.mail_public_keys(account_id,mail_account_id,fingerprint) ON DELETE CASCADE
 );
 ALTER TABLE app.mail_public_keys ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_public_keys FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_public_keys
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 ALTER TABLE app.mail_public_key_bindings ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_public_key_bindings FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_public_key_bindings
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 `,
} as const
