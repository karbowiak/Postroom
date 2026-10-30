import { aiSettings, classificationStatus } from '../../lib/ai'
export default defineEventHandler(() => ({ settings: aiSettings(), ...classificationStatus() }))
