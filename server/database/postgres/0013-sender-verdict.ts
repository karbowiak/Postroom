/**
 * Sender verdict: what the receiving server reported about the From domain, from the topmost
 * Authentication-Results header. It is stored with the render cache, so a saved sender grant loads
 * remote content only for verified mail. The render cache is only a cache: its rows have no verdict
 * yet, so they are cleared and computed again when a message is next opened. TRUNCATE also reaches
 * the rows of every user, which a DELETE under forced row-level security would not. Sender grants
 * in mail_sender_permissions are not touched.
 */
export const senderVerdictMigration = {
  id: '0013_sender_verdict',
  sql: /*sql*/ `
 ALTER TABLE app.mail_render_cache ADD COLUMN sender_verdict jsonb;
 TRUNCATE app.mail_render_cache;
`,
} as const
