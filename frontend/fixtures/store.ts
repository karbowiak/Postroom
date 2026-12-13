// The fixture backend's state: one slice per domain, seeded with synthetic data. Routes read and
// change it, so writes persist for the life of the app (a reload starts from the seed again).
import { seedActivity } from './activity'
import { seedCalendar } from './calendar'
import { seedContacts } from './contacts'
import { seedMail } from './mailSeed'
import { cardsSeed } from './mailCards'
import { seedMcp } from './mcp'
import { seedSettings } from './settings'

import { fixtureNow } from './clock'

export { fixtureNow }

export interface FixtureStore {
  now: number
  mail: ReturnType<typeof seedMail>
  calendar: ReturnType<typeof seedCalendar>
  contacts: ReturnType<typeof seedContacts>
  mcp: ReturnType<typeof seedMcp>
  activity: ReturnType<typeof seedActivity>
  settings: ReturnType<typeof seedSettings>
}

/**
 * `cards` (default true) adds the Inbox date list's mail (several days, bundles and highlights),
 * as the running app looks. `cards: false` keeps the small seed that the list tests count on, unbundled.
 */
export function createFixtureStore(now = fixtureNow, options: { cards?: boolean } = {}): FixtureStore {
  const calendar = seedCalendar(now)
  const contacts = seedContacts(now)
  const settings = seedSettings(now)
  const store: FixtureStore = { now, mail: seedMail(now), calendar, contacts, mcp: seedMcp(now), activity: seedActivity(now), settings }
  // Keywords another mail client set on the server, which no Postroom tag maps (the sidebar's Server keywords).
  store.mail.messages.forEach((message, index) => {
    const placement = message.placements[0]
    if (!placement) return
    if (index % 3 === 0) placement.serverKeywords = ['Later']
    if (index % 4 === 1) placement.serverKeywords = [...placement.serverKeywords, 'Clients']
  })
  if (options.cards !== false) store.mail.messages.push(...cardsSeed(store))
  // The small seed's Inbox shows each message as a card of its own: no tag bundles them.
  else store.mail.tags.forEach(tag => { tag.bundle = false })
  return store
}
