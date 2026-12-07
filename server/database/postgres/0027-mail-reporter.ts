/** Keep scoped inbound evidence and reporter decisions when a message leaves the Inbox. */
export const mailReporterMigration = {
  id: '0027_mail_reporter',
  sql: /*sql*/ `
 ALTER TABLE app.mail_render_cache ADD COLUMN source_digest text
   CHECK (length(source_digest)=64);

 CREATE TABLE app.mail_reporter_observations (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   mail_account_id bigint NOT NULL,
   source_digest text NOT NULL CHECK (length(source_digest)=64),
   observed_at bigint NOT NULL,
   sender_address text,
   reporter text CHECK (length(reporter)<=255),
   imported boolean NOT NULL DEFAULT false,
   PRIMARY KEY (account_id,mail_account_id,source_digest),
   FOREIGN KEY (account_id,mail_account_id) REFERENCES app.mail_accounts(account_id,id) ON DELETE CASCADE
 );
 CREATE INDEX mail_reporter_observations_recent
   ON app.mail_reporter_observations(account_id,mail_account_id,observed_at DESC,source_digest);

 CREATE TABLE app.mail_reporter_state (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   mail_account_id bigint NOT NULL,
   accepted_id text CHECK (length(accepted_id)<=255),
   pinned_id text CHECK (length(pinned_id)<=255),
   pin_expires_at bigint,
   include_history boolean NOT NULL DEFAULT false,
   snapshot jsonb,
   expires_at bigint NOT NULL DEFAULT 0,
   PRIMARY KEY (account_id,mail_account_id),
   FOREIGN KEY (account_id,mail_account_id) REFERENCES app.mail_accounts(account_id,id) ON DELETE CASCADE
 );

 ALTER TABLE app.mail_reporter_observations ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_reporter_observations FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_reporter_observations
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 ALTER TABLE app.mail_reporter_state ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_reporter_state FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_reporter_state
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));

 CREATE FUNCTION app.reset_mail_reporter() RETURNS trigger LANGUAGE plpgsql SET search_path = app AS $$
 BEGIN
   DELETE FROM app.mail_reporter_observations WHERE account_id=NEW.account_id AND mail_account_id=NEW.id;
   DELETE FROM app.mail_reporter_state WHERE account_id=NEW.account_id AND mail_account_id=NEW.id;
   RETURN NEW;
 END
 $$;
 CREATE TRIGGER reset_mail_reporter AFTER UPDATE OF host,port,security,username,email ON app.mail_accounts
   FOR EACH ROW WHEN ((OLD.host,OLD.port,OLD.security,OLD.username,OLD.email)
                  IS DISTINCT FROM (NEW.host,NEW.port,NEW.security,NEW.username,NEW.email))
   EXECUTE FUNCTION app.reset_mail_reporter();
 `,
} as const
