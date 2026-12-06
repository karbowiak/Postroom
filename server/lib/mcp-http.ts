import { publicUrl } from './config'

export const mcpResourceMetadataUrl = `${publicUrl}/.well-known/oauth-protected-resource/mcp`

export function mcpHttpError(status: number, message: string) {
  return Response.json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }, { status })
}
