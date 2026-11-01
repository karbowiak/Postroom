import { listDrafts } from '../../../lib/mail-compose'
export default defineEventHandler(async () => ({ drafts: await listDrafts() }))
