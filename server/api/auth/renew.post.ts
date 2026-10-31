import { renewSession } from '../../lib/browser-sessions'

export default defineEventHandler(event => ({ user: renewSession(event) }))
