import { z } from 'zod'
import { aiSettings } from './ai'
import { publishEvent } from './events'
import { readSetting, writeSetting } from './settings'

const setting = 'mail.inboxView'
const inboxView = z.enum(['cards', 'classic'])
export const inboxViewSchema = z.object({ choice: inboxView.nullable() }).strict()

export async function getInboxView() {
  const raw = await readSetting(setting)
  const choice = raw === '"cards"' ? 'cards' : raw === '"classic"' ? 'classic' : null
  const view = choice ?? ((await aiSettings()).enabled ? 'cards' : 'classic')
  return { choice, view } as const
}

export async function saveInboxView({ choice }: z.infer<typeof inboxViewSchema>) {
  await writeSetting(setting, choice)
  await publishEvent('settings', { section: 'mail' })
  return await getInboxView()
}
