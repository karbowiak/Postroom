import { session } from '../../lib/auth'
export default defineEventHandler(event => ({ user: session(event) }))
