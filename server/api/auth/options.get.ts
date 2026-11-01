import { isIP } from 'node:net'
import { config } from '../../lib/config'
import { authOptions } from '../../lib/users'
export default defineEventHandler(async () => ({
  ...(await authOptions()),
  // Defaults for signing in through a mailbox, offered only to accounts that have no password yet.
  server: config.IMAP_HOST
    ? `${isIP(config.IMAP_HOST) === 6 ? `[${config.IMAP_HOST}]` : config.IMAP_HOST}${config.IMAP_PORT === 993 ? '' : `:${config.IMAP_PORT}`}`
    : '',
  port: config.IMAP_PORT,
  security: 'tls' as const,
}))
