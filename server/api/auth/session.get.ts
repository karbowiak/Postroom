import { session } from '../../lib/auth'
export default defineEventHandler(async event => ({ user: await session(event) }))
