import { groupwareSettings } from '../../lib/connections'
export default defineEventHandler(async () => await groupwareSettings())
