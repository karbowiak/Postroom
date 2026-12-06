export const serviceOwnershipMigration = {
  id: '0015_service_ownership',
  sql: /*sql*/ `
 ALTER TABLE auth.accounts ALTER COLUMN data_key SET NOT NULL;
 ALTER TABLE app.mail_accounts ALTER COLUMN connected_account_id SET NOT NULL;
 ALTER TABLE app.groupware_accounts ALTER COLUMN connected_account_id SET NOT NULL;
 ALTER TABLE app.mailboxes ALTER COLUMN mail_account_id SET NOT NULL;
 ALTER TABLE app.dav_collections ALTER COLUMN connection_id SET NOT NULL;
 -- A user can create a local draft before connecting a mailbox. Its mail_account_id stays nullable.
 DELETE FROM auth.instance_settings WHERE key IN ('mail','nextcloud','ollama_origins');
 `,
} as const
