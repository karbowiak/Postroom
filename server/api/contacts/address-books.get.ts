import { listDavCollections } from '../../lib/dav'
export default defineEventHandler(async () => ({ addressBooks: await listDavCollections('contacts') }))
