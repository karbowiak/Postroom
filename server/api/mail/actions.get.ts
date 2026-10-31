import { mailActionHistory } from '../../lib/mail-actions'
export default defineEventHandler(() => ({ actions: mailActionHistory() }))
