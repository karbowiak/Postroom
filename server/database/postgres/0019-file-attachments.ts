/**
 * has_attachments counts files only: an attachment marked inline (an image the body shows, such as a
 * signature logo) no longer counts. An attachment with no inline mark yet still counts until sync or
 * the inline image check marks it. The column stays generated, so every write of attachments keeps it
 * current, and PostgreSQL rebuilds the messages_attachments index with the new values.
 */
export const fileAttachmentsMigration = {
  id: '0019_file_attachments',
  sql: /*sql*/ `
 ALTER TABLE app.messages ALTER COLUMN has_attachments
   SET EXPRESSION AS (jsonb_path_exists(attachments, '$[*] ? (!exists(@.inline) || @.inline != true)'));
 `,
} as const
