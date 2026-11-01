import { listAudit } from '../../lib/audit'
export default defineEventHandler(async () => await listAudit())
