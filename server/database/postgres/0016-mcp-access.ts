export const mcpAccessMigration = {
  id: '0016_mcp_access',
  sql: /*sql*/ `
 ALTER TABLE auth.accounts ADD COLUMN mcp_enabled boolean NOT NULL DEFAULT true;
 `,
} as const
