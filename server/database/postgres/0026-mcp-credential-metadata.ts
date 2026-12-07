export const mcpCredentialMetadataMigration = {
  id: '0026_mcp_credential_metadata',
  sql: /*sql*/ `
 ALTER TABLE auth.oauth_tokens
   ADD COLUMN created_at bigint,
   ADD COLUMN redirect_host text,
   ADD COLUMN last_used_at bigint;
 ALTER TABLE auth.api_tokens ADD COLUMN last_used_at bigint;
 `,
} as const
