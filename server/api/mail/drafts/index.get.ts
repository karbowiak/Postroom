import { listDrafts } from '../../../lib/mail-compose'
export default defineEventHandler(() => ({ drafts: listDrafts() }))
