import { renewSession } from '../../lib/browser-sessions'
export default defineEventHandler(async event => ({ user: await renewSession(event) }))
