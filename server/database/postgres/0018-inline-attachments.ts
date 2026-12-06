/**
 * Inline attachments: the messages whose image attachments have no inline mark yet. A background
 * job reads their IMAP BODYSTRUCTURE and marks each attachment, so this index shrinks to nothing and
 * the scheduler's check that work remains stays cheap. The predicate must match uncheckedInlineSQL in
 * server/lib/attachment-inline.ts for the planner to use the index.
 */
export const inlineAttachmentsMigration = {
  id: '0018_inline_attachments',
  sql: /*sql*/ `
 CREATE INDEX messages_inline_unchecked ON app.messages(account_id,id)
   WHERE jsonb_path_exists(attachments, '$[*] ? (!exists(@.inline) && @.contentType like_regex "^image/" flag "i")');
 `,
} as const
