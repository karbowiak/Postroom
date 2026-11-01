import { defineEventHandler, setHeaders, createError } from 'h3'
import { requireSession, requireOrigin } from '../lib/auth'
import { privateRobots } from '../../shared/page-metadata'
export default defineEventHandler(async event => {
  setHeaders(event, {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': privateRobots,
  })
  if (/^\/(api|oauth|mcp|\.well-known)(\/|$)/.test(event.path)) {
    setHeaders(event, { 'Cache-Control': 'no-store' })
  }
  if (event.path.startsWith('/_nitro')) throw createError({ statusCode: 404 })
  if (!event.path.startsWith('/api/')) return
  // Nuxt Icon's public static collection route contains no account data.
  if (event.method === 'GET' && event.path.startsWith('/api/_nuxt_icon/')) return
  if (!['GET', 'HEAD', 'OPTIONS'].includes(event.method)) requireOrigin(event)
  if (
    !['/api/auth/login', '/api/auth/logout', '/api/auth/session', '/api/auth/options'].includes(
      event.path.split('?')[0]!,
    )
  ) {
    await requireSession(event)
  }
})
