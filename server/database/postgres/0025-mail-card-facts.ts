/** Bounded, per-copy indexes for inbox highlights and sources lost after MIME parsing. */
export const mailCardFactsMigration = {
  id: '0025_mail_card_facts',
  sql: /*sql*/ `
 CREATE TABLE app.mail_card_sources (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   message_id bigint NOT NULL,
   input_digest text NOT NULL CHECK (length(input_digest)=64),
   extractor_revision integer NOT NULL,
   calendars jsonb NOT NULL CHECK (octet_length(calendars::text)<=16384 AND jsonb_array_length(calendars)<=4),
   list_mail boolean NOT NULL,
   PRIMARY KEY (account_id,message_id),
   FOREIGN KEY (account_id,message_id) REFERENCES app.messages(account_id,id) ON DELETE CASCADE
 );
 CREATE TABLE app.mail_card_results (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   message_id bigint NOT NULL,
   layer text NOT NULL CHECK (layer IN ('local','ai')),
   source_key text NOT NULL CHECK (length(source_key)=64),
   input_digest text NOT NULL CHECK (length(input_digest)=64),
   extractor_revision integer NOT NULL,
   settings_generation bigint NOT NULL,
   outcome text NOT NULL CHECK (outcome IN ('ready','no_match','partial')),
   entities jsonb NOT NULL CHECK (octet_length(entities::text)<=16384 AND jsonb_array_length(entities)<=4),
   updated_at bigint NOT NULL,
   PRIMARY KEY (account_id,message_id,layer),
   FOREIGN KEY (account_id,message_id) REFERENCES app.messages(account_id,id) ON DELETE CASCADE
 );
 ALTER TABLE app.mail_card_sources ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_card_sources FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_card_sources
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 ALTER TABLE app.mail_card_results ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_card_results FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_card_results
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 ALTER TABLE app.work_items DROP CONSTRAINT work_items_kind_check,
   ADD CONSTRAINT work_items_kind_check CHECK (kind IN ('embed','classify','mirror','notify','card'));
 `,
} as const
