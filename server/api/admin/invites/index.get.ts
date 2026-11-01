import { listInvites } from '../../../lib/users'
export default defineEventHandler(async () => await listInvites())
