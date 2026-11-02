import { instanceUsage } from '../../lib/instance-usage'
export default defineEventHandler(async () => await instanceUsage())
