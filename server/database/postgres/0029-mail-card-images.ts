/** Private image derivatives for indexed mail copies and previously geocoded places. */
export const mailCardImagesMigration = {
  id: '0029_mail_card_images',
  sql: /*sql*/ `
 CREATE TABLE app.mail_card_thumbnails (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   message_id bigint NOT NULL,
   part_index integer NOT NULL CHECK (part_index>=0),
   revision integer NOT NULL,
   input_digest text NOT NULL CHECK (length(input_digest)=64),
   width integer NOT NULL CHECK (width BETWEEN 1 AND 480),
   height integer NOT NULL CHECK (height BETWEEN 1 AND 480),
   mime_type text NOT NULL CHECK (mime_type='image/webp'),
   image bytea NOT NULL,
   byte_count integer GENERATED ALWAYS AS (octet_length(image)) STORED
     CHECK (byte_count BETWEEN 1 AND 49152),
   created_at bigint NOT NULL,
   PRIMARY KEY (account_id,message_id,part_index,revision),
   FOREIGN KEY (account_id,message_id) REFERENCES app.messages(account_id,id) ON DELETE CASCADE
 );
 CREATE INDEX mail_card_thumbnails_age ON app.mail_card_thumbnails(account_id,created_at,message_id,part_index);

 CREATE TABLE app.mail_card_maps (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   query text NOT NULL,
   image_id text NOT NULL CHECK (length(image_id)=64),
   image bytea NOT NULL CHECK (octet_length(image) BETWEEN 1 AND 131072),
   expires_at bigint NOT NULL,
   PRIMARY KEY (account_id,query),
   FOREIGN KEY (account_id,query) REFERENCES app.event_places(account_id,query) ON DELETE CASCADE
 );

 CREATE TABLE app.mail_card_map_tiles (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   tile text NOT NULL,
   image bytea NOT NULL CHECK (octet_length(image) BETWEEN 1 AND 262144),
   expires_at bigint NOT NULL,
   etag text CHECK (length(etag)<=256),
   last_modified text CHECK (length(last_modified)<=128),
   PRIMARY KEY (account_id,tile)
 );

 ALTER TABLE app.mail_card_thumbnails ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_card_thumbnails FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_card_thumbnails
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 ALTER TABLE app.mail_card_maps ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_card_maps FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_card_maps
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 ALTER TABLE app.mail_card_map_tiles ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.mail_card_map_tiles FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.mail_card_map_tiles
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 `,
} as const
