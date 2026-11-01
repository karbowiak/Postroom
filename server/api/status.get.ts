import { status } from '../lib/status'
export default defineEventHandler(async () => await status())
