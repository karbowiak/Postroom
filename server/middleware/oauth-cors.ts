import { defineEventHandler, getHeader, sendNoContent, setHeader } from 'h3'
import { chatGptOrigin, claudeOrigin } from '../lib/oauth-clients'

export default defineEventHandler(event => {
  const path = event.path.split('?')[0]!
  const discovery = /^\/\.well-known\/oauth-(authorization-server|protected-resource(?:\/mcp)?)$/.test(path)
  const grant = /^\/oauth\/(register|token|revoke)$/.test(path)
  if (!discovery && !grant) return

  setHeader(event, 'Vary', 'Origin')
  const origin = getHeader(event, 'origin')
  if (origin !== chatGptOrigin && origin !== claudeOrigin) return

  setHeader(event, 'Access-Control-Allow-Origin', origin)
  if (event.method !== 'OPTIONS') return
  setHeader(event, 'Access-Control-Allow-Methods', discovery ? 'GET' : 'POST')
  setHeader(event, 'Access-Control-Allow-Headers', 'Content-Type, MCP-Protocol-Version')
  return sendNoContent(event)
})
