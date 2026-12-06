import { listDavCollections } from '../../lib/dav'
export default defineEventHandler(async () => ({ calendars: await listDavCollections('calendar') }))
