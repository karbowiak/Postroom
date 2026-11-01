import { systemInfo } from '../lib/system-info'
export default defineEventHandler(async () => await systemInfo())
