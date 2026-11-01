import { listUsers } from '../../../lib/users'
export default defineEventHandler(async () => await listUsers())
