/**
 * Account management: admin-issued password reset links, an audit trail of administrative changes,
 * and enough per-session detail for people to recognise and sign out their own devices.
 */
export const accountManagementMigration = {
  id: '0007_account_management',
  sql: /*sql*/ `
 ALTER TABLE auth.sessions
   ADD COLUMN created_at bigint,
   ADD COLUMN last_seen_at bigint,
   ADD COLUMN user_agent text NOT NULL DEFAULT '';

 CREATE TABLE auth.password_resets (
   token_hash text PRIMARY KEY,
   account_id uuid NOT NULL REFERENCES auth.accounts ON DELETE CASCADE,
   created_by uuid REFERENCES auth.accounts ON DELETE SET NULL,
   clear_two_step integer NOT NULL DEFAULT 0 CHECK (clear_two_step IN (0,1)),
   created_at bigint NOT NULL,
   expires_at bigint NOT NULL,
   used_at bigint
 );
 CREATE INDEX password_resets_account ON auth.password_resets(account_id);
 CREATE INDEX password_resets_created_by ON auth.password_resets(created_by);

 -- Who changed what in administration. Emails are copied so entries stay readable after deletions.
 CREATE TABLE auth.audit_log (
   id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
   actor_id uuid REFERENCES auth.accounts ON DELETE SET NULL,
   actor_email text NOT NULL DEFAULT '',
   action text NOT NULL,
   target_id uuid REFERENCES auth.accounts ON DELETE SET NULL,
   target_email text NOT NULL DEFAULT '',
   detail text NOT NULL DEFAULT '',
   created_at bigint NOT NULL
 );
 CREATE INDEX audit_log_created ON auth.audit_log(created_at DESC);
 CREATE INDEX audit_log_actor ON auth.audit_log(actor_id);
 CREATE INDEX audit_log_target ON auth.audit_log(target_id);
 `,
} as const
