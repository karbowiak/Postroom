import { getHeader, type H3Event } from 'h3'
import { publicUrl } from './config'

export const mcpResourceMetadataUrl = `${publicUrl}/.well-known/oauth-protected-resource/mcp`

export function isMcpRootPost(event: H3Event) {
  if (event.method !== 'POST' || event.path.split('?')[0] !== '/') return false
  const mediaType = getHeader(event, 'content-type')?.split(';')[0]?.trim().toLowerCase()
  // Keep the content types used by browser forms on the website route.
  if (
    mediaType === 'application/x-www-form-urlencoded' ||
    mediaType === 'multipart/form-data' ||
    mediaType === 'text/plain'
  ) {
    return false
  }
  return (
    mediaType === 'application/json' ||
    (getHeader(event, 'accept') || '').toLowerCase().includes('text/event-stream') ||
    /^Bearer(?:\s|$)/i.test(getHeader(event, 'authorization') || '')
  )
}

export function mcpHttpError(status: number, message: string) {
  return Response.json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }, { status })
}
