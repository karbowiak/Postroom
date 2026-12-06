import { createError, defineEventHandler, getHeader } from 'h3'
import { useNitroApp } from 'nitropack/runtime'
import { databaseReady } from '../lib/database-ready'
import { isMcpRootPost } from '../lib/mcp-http'
import { mcpCors } from './oauth-cors'

export default defineEventHandler(async event => {
  if (!isMcpRootPost(event)) return
  const originError = mcpCors(event)
  if (originError) return originError
  await databaseReady

  const route = await useNitroApp().h3App.resolve('/mcp')
  if (route?.route !== '/mcp') throw createError({ statusCode: 503, message: 'MCP endpoint is unavailable' })
  // The toolkit redirects HTML requests before checking authentication.
  const accept = getHeader(event, 'accept')
  if (accept?.includes('text/html') && event.node?.req) {
    event.node.req.headers.accept = accept
      .split(',')
      .filter(media => !media.trim().startsWith('text/html'))
      .join(',')
  }
  return route.handler(event)
})
