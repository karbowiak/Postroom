/**
 * Accounts become users: they sign in with a password (optionally a second factor) or a passkey,
 * carry a role and can be disabled. Mail is a connection the user adds, so `server_key` stays empty
 * until then. Invites admit new users.
 */
export const usersMigration = {
  id: '0006_users',
  sql: /*sql*/ `
 ALTER TABLE auth.accounts
   ADD COLUMN name text NOT NULL DEFAULT '',
   ADD COLUMN password_hash text,
   ADD COLUMN password_changed_at bigint,
   ADD COLUMN role text NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
   ADD COLUMN disabled_at bigint,
   ADD COLUMN totp_secret text,
   ADD COLUMN totp_enabled_at bigint,
   ADD COLUMN totp_last_step bigint;
 COMMENT ON COLUMN auth.accounts.totp_secret IS 'AES-256-GCM envelope, like credentials.';
 -- On existing installs the first account administers the instance.
 UPDATE auth.accounts SET role='admin'
   WHERE id=(SELECT id FROM auth.accounts ORDER BY created_at,id LIMIT 1);
 CREATE UNIQUE INDEX accounts_login_email ON auth.accounts(lower(email)) WHERE password_hash IS NOT NULL;

 CREATE TABLE auth.recovery_codes (
   account_id uuid NOT NULL REFERENCES auth.accounts ON DELETE CASCADE,
   code_hash text NOT NULL,
   used_at bigint,
   PRIMARY KEY (account_id,code_hash)
 );

 CREATE TABLE auth.passkeys (
   id text PRIMARY KEY,
   account_id uuid NOT NULL REFERENCES auth.accounts ON DELETE CASCADE,
   public_key text NOT NULL,
   counter bigint NOT NULL DEFAULT 0,
   transports text NOT NULL DEFAULT '',
   device_type text NOT NULL DEFAULT '',
   backed_up integer NOT NULL DEFAULT 0 CHECK (backed_up IN (0,1)),
   name text NOT NULL DEFAULT '',
   created_at bigint NOT NULL,
   last_used_at bigint
 );
 CREATE INDEX passkeys_account ON auth.passkeys(account_id);

 -- Short-lived sign-in steps: a password accepted pending its second factor, or a WebAuthn challenge.
 CREATE TABLE auth.auth_challenges (
   id text PRIMARY KEY,
   kind text NOT NULL CHECK (kind IN ('second-factor','passkey-register','passkey-login')),
   account_id uuid REFERENCES auth.accounts ON DELETE CASCADE,
   challenge text NOT NULL DEFAULT '',
   remember integer NOT NULL DEFAULT 0 CHECK (remember IN (0,1)),
   attempts integer NOT NULL DEFAULT 0,
   expires_at bigint NOT NULL
 );
 CREATE INDEX auth_challenges_expiry ON auth.auth_challenges(expires_at);
 CREATE INDEX auth_challenges_account ON auth.auth_challenges(account_id);

 CREATE TABLE auth.invites (
   token_hash text PRIMARY KEY,
   email text,
   role text NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
   note text NOT NULL DEFAULT '',
   created_by uuid REFERENCES auth.accounts ON DELETE SET NULL,
   created_at bigint NOT NULL,
   expires_at bigint NOT NULL,
   used_at bigint,
   used_by uuid REFERENCES auth.accounts ON DELETE SET NULL
 );
 CREATE INDEX invites_open ON auth.invites(expires_at) WHERE used_at IS NULL;
 CREATE INDEX invites_created_by ON auth.invites(created_by);
 CREATE INDEX invites_used_by ON auth.invites(used_by);
 `,
} as const
