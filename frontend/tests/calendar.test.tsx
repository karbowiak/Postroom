import { expect, test } from 'nsh/test'
import { openAt, pathText } from './helpers'
import type { App } from './helpers'

const openCalendar = (width = 1440, height = 900) =>
  openAt('./FixtureApp.tsx', 'id:chip-103:2026-12-07T09:00:00Z-2026-12-07', { width, height, host: { params: { initialPath: '/calendar', showRoute: true } } })
const path = (app: App) => pathText(app, '/calendar')
/** The event dialog's Alerts fact, as it reads. */
const alertsFact = (app: App) => app.accessibility('id:event-alerts-fact')?.name

test('month grid shows the seeded events, calendars and agenda', async () => {
  const app = await openCalendar()
  expect(app.texts()).toContain('December 2026')
  expect(app.texts()).toContain('10 events this month')
  for (const title of ['Design review', 'Lunch with Ada', 'Climbing', 'Quarterly planning', 'Nordic.js conference', 'Launch']) {
    expect(app.texts()).toContain(title)
  }
  // The conference is one bar across Thursday to Sunday, not a chip per day.
  expect(app.count('id:bar-108:2026-12-17-2')).toBe(1)
  expect(app.shows('id:chip-108:2026-12-17-2026-12-18')).toBe(false)
  await app.waitFor('text:HOME CLOUD')
  expect(app.texts()).toContain('OFFICE CALENDARS')
  expect(app.texts().some(t => t.startsWith('Today'))).toBe(true)
  expect(app.texts()).toContain('· Tomorrow')
  expect(app.shows('id:agenda-103:2026-12-07T09:00:00Z')).toBe(true)
})

test('switches between day, week and month', async () => {
  const app = await openCalendar()
  await app.press('label:Week')
  await app.waitFor('id:time-grid')
  expect(app.texts()).toContain('7 Dec – 13 Dec 2026')
  expect(app.texts()).toContain('Week 50')
  expect(app.shows('id:tg-104:2026-12-08T16:00:00Z-2026-12-08')).toBe(true)
  await app.press('label:Day')
  await app.waitFor('text:Monday 7 December')
  expect(app.shows('id:tg-103:2026-12-07T09:00:00Z-2026-12-07')).toBe(true)
  expect(app.shows('id:tg-104:2026-12-08T16:00:00Z-2026-12-08')).toBe(false)
  await app.press('label:Month')
  await app.waitFor('id:month-grid')
  expect(app.texts()).toContain('December 2026')
})

test('pages with previous, next, today and Alt+arrows', async () => {
  const app = await openCalendar()
  expect(app.enabled('id:calendar-today')).toBe(false)
  await app.press('id:calendar-next')
  await app.waitFor('text:January 2027')
  await app.waitFor('text:Ski trip')
  expect(app.enabled('id:calendar-today')).toBe(true)
  await app.press('id:calendar-today')
  await app.waitFor('text:December 2026')
  await app.press('id:calendar-previous')
  await app.waitFor('text:November 2026')
  await app.keyboard.press('alt+right')
  await app.waitFor('text:December 2026')
  await app.keyboard.press('alt+right')
  await app.waitFor('text:January 2027')
  await app.keyboard.press('alt+left')
  await app.waitFor('text:December 2026')
  // In week view the arrows move a week.
  await app.press('id:calendar-today')
  await app.press('label:Week')
  await app.waitFor('text:7 Dec – 13 Dec 2026')
  await app.press('id:calendar-next')
  await app.waitFor('text:14 Dec – 20 Dec 2026')
})

test('opening an event shows its card and its address', async () => {
  const app = await openCalendar()
  await app.press('id:chip-104:2026-12-08T16:00:00Z-2026-12-08')
  await app.waitFor('id:event-card')
  expect(app.texts()).toContain('Boulders')
  await app.waitUntil(() => path(app) === '/calendar/104%3A2026-12-08T16%3A00%3A00Z')
  await app.press('label:Open event')
  await app.waitFor('id:event-dialog')
  expect(app.texts()).toContain('Edit event')
  // The open dialog has an address of its own, so Back returns to the card.
  expect(path(app)).toBe('/calendar/104%3A2026-12-08T16%3A00%3A00Z/open')
  await app.press('text:Cancel')
  await app.waitUntil(() => path(app) === '/calendar')
  expect(app.shows('id:event-dialog')).toBe(false)
})

test('creates, edits and deletes an event through the dialog', async () => {
  const app = await openCalendar()
  await app.press('id:calendar-new')
  await app.waitFor('id:event-dialog')
  expect(app.texts()).toContain('New event')
  expect(app.enabled('id:event-save')).toBe(false)
  await app.type('id:event-title', 'Synthetic standup')
  await app.type('id:event-location', 'Room 2')
  await app.press('id:event-save')
  await app.waitFor('text:Event created')
  expect(app.shows('id:event-dialog')).toBe(false)
  // It lands on today, 09:00–10:00, in the grid and the day agenda.
  await app.waitFor('id:chip-113:2026-12-07T08:00:00Z-2026-12-07')
  expect(app.shows('id:agenda-113:2026-12-07T08:00:00Z')).toBe(true)
  expect(app.texts()).toContain('11 events this month')

  // Edit: a double click opens the dialog; a new title saves.
  await app.press('id:agenda-113:2026-12-07T08:00:00Z')
  await app.waitFor('id:event-card')
  await app.press('text:Edit')
  await app.waitFor('text:Edit event')
  await app.clear('id:event-title')
  await app.type('id:event-title', 'Synthetic retro')
  await app.press('id:event-save')
  await app.waitFor('text:Event updated')
  await app.waitFor('text:Synthetic retro')
  expect(app.texts()).not.toContain('Synthetic standup')

  // Delete from the dialog, with its confirmation.
  await app.press('id:agenda-113:2026-12-07T08:00:00Z')
  await app.press('label:Open event')
  await app.waitFor('id:event-delete')
  await app.press('id:event-delete')
  await app.press('id:confirm-delete')
  await app.waitFor('text:Event deleted')
  await app.waitUntil(() => !app.texts().includes('Synthetic retro'))
  expect(app.texts()).toContain('10 events this month')
  expect(path(app)).toBe('/calendar')
})

test('an event keeps any number of alerts, from the presets or a custom time', async () => {
  const app = await openCalendar()
  await app.press('id:calendar-new')
  await app.waitFor('id:event-dialog')
  await app.type('id:event-title', 'Synthetic check-up')
  expect(alertsFact(app)).toBe('None')
  await app.press('id:alert-add')
  await app.press('id:alert-add')
  // A custom one: 45 minutes before.
  await app.press('id:alert-add-custom')
  await app.clear('id:alert-custom-amount')
  await app.type('id:alert-custom-amount', '45')
  await app.press('id:alert-custom-apply')
  await app.waitFor('id:alert-2')
  expect(alertsFact(app)).toBe('At time of event, 5 minutes before, 45 minutes before')
  await app.press('id:event-save')
  await app.waitFor('text:Event created')

  // Saved with the event: the dialog shows them again, and one can go.
  await app.press('id:agenda-113:2026-12-07T08:00:00Z')
  await app.waitFor('id:event-card')
  await app.press('text:Edit')
  await app.waitFor('id:alert-2')
  await app.press('id:alert-remove-1')
  expect(alertsFact(app)).toBe('At time of event, 45 minutes before')
  await app.press('id:event-save')
  await app.waitFor('text:Event updated')
  await app.press('id:agenda-113:2026-12-07T08:00:00Z')
  await app.press('label:Open event')
  await app.waitFor('id:event-alerts-fact')
  expect(alertsFact(app)).toBe('At time of event, 45 minutes before')
})

test('creates a timed event from the week grid and shows it in Coming up', async () => {
  const app = await openCalendar()
  // A double click on a day starts a new event there.
  await app.press('id:day-2026-12-10')
  await app.press('id:day-2026-12-10')
  await app.waitFor('id:event-dialog')
  await app.type('id:event-title', 'Planning poker')
  await app.press('id:event-save')
  await app.waitFor('text:Event created')
  await app.waitFor('id:upcoming-113:2026-12-10T08:00:00Z')
  await app.press('label:Week')
  await app.waitFor('id:tg-113:2026-12-10T08:00:00Z-2026-12-10')
})

test('hides a calendar from the grid', async () => {
  const app = await openCalendar()
  await app.waitFor('id:calendar-1')
  await app.press('id:calendar-1')
  await app.waitUntil(() => !app.shows('id:chip-104:2026-12-08T16:00:00Z-2026-12-08'))
  expect(app.texts()).toContain('Design review')
  await app.press('id:calendar-1')
  await app.waitFor('id:chip-104:2026-12-08T16:00:00Z-2026-12-08')
})

test('closing the event card leaves the event address', async () => {
  const app = await openCalendar()
  await app.press('id:chip-104:2026-12-08T16:00:00Z-2026-12-08')
  await app.waitFor('id:event-card')
  await app.press('label:Close')
  await app.waitUntil(() => path(app) === '/calendar')
  expect(app.shows('id:event-card')).toBe(false)
})

test('a deep link opens the event dialog on its day', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:event-dialog', { width: 1440, height: 900, host: { params: { initialPath: '/calendar/' + encodeURIComponent('109:2026-12-21T08:00:00Z'), showRoute: true } } })
  expect(app.texts()).toContain('Edit event')
  expect(app.texts()).toContain('Monday 21 December · 09:00–10:00')
  await app.press('text:Cancel')
  await app.waitUntil(() => path(app) === '/calendar')
  expect(app.texts()).toContain('December 2026')
})

test('the event dialog follows the calendars that load after it opens', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:event-dialog', { width: 1440, height: 900, host: { params: { initialPath: '/calendar/' + encodeURIComponent('109:2026-12-21T08:00:00Z') + '/open', slowCalendar: true, showRoute: true } } })
  // Read only until the calendar list says the event's calendar takes writes.
  await app.waitFor('text:Edit event')
  await app.waitFor('id:event-save')
  expect(app.texts()).not.toContain('This calendar is read only.')
})

test('a phone shows the compact grid above the agenda', async () => {
  const app = await openAt('./FixtureApp.tsx', 'text:Dentist', { width: 390, height: 800, host: { params: { initialPath: '/calendar', showRoute: true } } })
  expect(app.shows('id:calendar-sidebar')).toBe(false)
  expect(app.shows('id:calendar-title-menu')).toBe(true)
  expect(app.texts()).toContain('· Tomorrow')
  expect(app.shows('id:chip-104:2026-12-08T16:00:00Z-2026-12-08')).toBe(false)
})

test('an event at a place shows its map and map links', async () => {
  const app = await openCalendar()
  await app.press('label:Climbing >> nth=0')
  await app.waitFor('id:event-card')
  await app.waitFor('id:event-map')
  expect(app.shows('label:Map of Boulders')).toBe(true)
  for (const name of ['OpenStreetMap', 'Google', 'Apple']) expect(app.texts()).toContain(name)
})
