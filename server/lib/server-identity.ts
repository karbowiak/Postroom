import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { createError } from 'h3'
import type { MailServer } from '../../shared/connections'

export function serverHost(input: string) {
  const host = input
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  const normalized = isIP(host) ? host : domainToASCII(host)
  if (
    !normalized ||
    normalized.length > 253 ||
    /[\s/@?#\\]/.test(normalized) ||
    (!isIP(normalized) && !/^[a-z0-9.-]+$/.test(normalized))
  ) {
    throw createError({ statusCode: 400, message: 'Enter a valid server hostname.' })
  }
  return normalized
}
export function mailServerKey(server: MailServer) {
  return JSON.stringify([serverHost(server.host), server.port, server.security || 'tls'])
}
export function parseMailServer(value: string, port?: number, security?: 'tls' | 'starttls'): MailServer {
  let url: URL
  try {
    url = new URL(value.includes('://') ? value : `imaps://${value}`)
  } catch {
    throw createError({
      statusCode: 400,
      message: 'Enter an IMAP server hostname, optionally with its port.',
    })
  }
  if (
    !['imap:', 'imaps:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname && url.pathname !== '/')
  ) {
    throw createError({
      statusCode: 400,
      message: 'Use an IMAP hostname, not a URL with credentials or a path.',
    })
  }
  const mode = security || (url.protocol === 'imap:' ? 'starttls' : 'tls')
  return {
    host: serverHost(url.hostname),
    port: port || Number(url.port) || (mode === 'tls' ? 993 : 143),
    security: mode,
  }
}
