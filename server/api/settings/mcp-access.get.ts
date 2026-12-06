import { requireSession } from '../../lib/auth'
import { getMcpAccess } from '../../lib/mcp-access'

export default defineEventHandler(async event => getMcpAccess((await requireSession(event)).accountId))
