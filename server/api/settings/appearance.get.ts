import { appearanceSettings } from '../../lib/appearance'
export default defineEventHandler(async () => ({ settings: await appearanceSettings() }))
