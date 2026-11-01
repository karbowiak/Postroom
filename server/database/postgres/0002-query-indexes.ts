export const queryIndexesMigration = {
  id: '0002_query_indexes',
  sql: /*sql*/ `
 ALTER TABLE app.messages ADD COLUMN identity text
 GENERATED ALWAYS AS(coalesce(message_id,'') || chr(10) || content_hash) STORED;
 DROP INDEX app.messages_identity;
 CREATE INDEX messages_identity ON app.messages(account_id,identity);
 `,
} as const
