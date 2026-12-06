export const mailTriageMigration = {
  id: '0022_mail_triage',
  sql: /*sql*/ `
 CREATE TABLE app.mail_triage (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   id uuid NOT NULL,
   context jsonb NOT NULL,
   preview jsonb NOT NULL,
   expires_at bigint NOT NULL,
   confirmed_at bigint,
   PRIMARY KEY (account_id,id)
 );
 CREATE INDEX mail_triage_expiry ON app.mail_triage(account_id,expires_at);

 CREATE TABLE app.mail_triage_batches (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   operation_id uuid NOT NULL,
   sequence integer NOT NULL,
   mail_account_id bigint NOT NULL,
   destination text NOT NULL,
   request_id uuid NOT NULL,
   expected jsonb NOT NULL CHECK (jsonb_array_length(expected) BETWEEN 1 AND 100),
   result jsonb,
   PRIMARY KEY (account_id,operation_id,sequence),
   FOREIGN KEY (account_id,operation_id) REFERENCES app.mail_triage ON DELETE CASCADE
 );

 ALTER TABLE app.mail_triage ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_triage FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_triage
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 ALTER TABLE app.mail_triage_batches ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_triage_batches FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_triage_batches
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 `,
} as const
