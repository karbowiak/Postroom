import { connectionSettings } from '../../lib/connections'
export default defineEventHandler(async () => await connectionSettings())
