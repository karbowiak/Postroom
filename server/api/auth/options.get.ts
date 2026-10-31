import { config } from '../../lib/config'
import { isIP } from 'node:net'
export default defineEventHandler(() => ({
  server: config.IMAP_HOST
    ? `${isIP(config.IMAP_HOST) === 6 ? `[${config.IMAP_HOST}]` : config.IMAP_HOST}${config.IMAP_PORT === 993 ? '' : `:${config.IMAP_PORT}`}`
    : '',
  port: config.IMAP_PORT,
  security: 'tls' as const,
}))
