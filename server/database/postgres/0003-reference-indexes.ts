export const referenceIndexesMigration = {
  id: '0003_reference_indexes',
  sql: /*sql*/ `
 CREATE INDEX api_tokens_account ON auth.api_tokens(account_id);
 CREATE INDEX oauth_codes_account ON auth.oauth_codes(account_id);
 CREATE INDEX oauth_tokens_account ON auth.oauth_tokens(account_id);
 CREATE INDEX embeddings_chunk ON app.embeddings(account_id,chunk_id);
 CREATE INDEX jobs_chunk ON app.jobs(account_id,chunk_id);
 CREATE INDEX draft_attachments_draft ON app.mail_draft_attachments(account_id,draft_id);
 CREATE INDEX keyword_jobs_tag ON app.mail_keyword_jobs(account_id,tag_id);
 CREATE INDEX mail_arrivals_message ON app.mail_arrivals(account_id,message_id);
 `,
} as const
