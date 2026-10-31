import { appearanceSettings } from '../../lib/appearance'

export default defineEventHandler(() => ({ settings: appearanceSettings() }))
