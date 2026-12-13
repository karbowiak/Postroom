import { expect, open, test } from 'nsh/test'
import { openAt, readout } from './helpers'
import type { App } from './helpers'
import type { ShipmentHighlight } from '../data/mailHighlight'
import { dateBlock, fileKind, knownHighlightKinds, fileTypeLabel, highlightMoment, highlightWhen, rowHighlights, shipmentWhen } from '../data/mailHighlight'

// The fixture clock: Monday 7 December 2026, 11:00 UTC.
const now = Date.UTC(2026, 11, 7, 11, 0)

const openCards = (width = 1440, height = 900) => openAt('./MailCardsProbe.tsx', 'id:day-2026-12-07', { width, height })

/** Scrolls the cards list until `selector` is on screen; the list is virtualized. */
async function scrollTo(app: App, selector: string) {
  for (let i = 0; i < 12 && !app.shows(selector); i++) await app.scroll('id:cards-list', 400)
  await app.waitFor(selector)
}

test('formats highlight dates, files and parcels', () => {
  expect(highlightMoment({ iso: '2026-12-10' })).toEqual({ day: '2026-12-10', clock: '' })
  // A UTC time moves to the display zone; a wall time with its zone keeps its clock there.
  expect(highlightMoment({ iso: '2026-12-10T13:00:00Z' })).toEqual({ day: '2026-12-10', clock: '14:00' })
  // nsh knows only the zones nsh.json lists: another zone keeps the sender's wall time.
  expect(highlightMoment({ iso: '2026-12-10T08:00:00', zone: 'America/New_York' })).toEqual({ day: '2026-12-10', clock: '08:00' })
  expect(highlightMoment({ iso: '2026-12-10T08:00:00-05:00' })).toEqual({ day: '2026-12-10', clock: '14:00' })
  expect(highlightMoment({ iso: '2026-12-10T19:00:00', zone: 'Europe/Copenhagen' })).toEqual({ day: '2026-12-10', clock: '19:00' })
  expect(highlightWhen({ iso: '2026-12-10T19:00:00', zone: 'Europe/Copenhagen' }, { iso: '2026-12-10T21:30:00', zone: 'Europe/Copenhagen' }, now)).toBe('Thu 10 Dec · 19:00–21:30')
  expect(highlightWhen({ iso: '2026-12-08' }, { iso: '2026-12-10' }, now)).toBe('Tomorrow – Wed 9 Dec')
  expect(highlightWhen({ iso: '2027-01-04' }, null, now)).toBe('Mon 4 Jan 2027')
  expect(dateBlock({ iso: '2026-12-10T19:00:00' })).toEqual({ month: 'DEC', day: '10', weekday: 'Thu' })
  expect(fileKind('application/pdf', 'a.pdf')).toBe('pdf')
  expect(fileKind('application/octet-stream', 'Budget.xlsx')).toBe('spreadsheet')
  expect(fileKind('image/png', 'x.png')).toBe('image')
  expect(fileTypeLabel({ type: 'application/pdf', filename: 'Invoice' })).toBe('PDF')
  expect(fileTypeLabel({ type: 'application/zip', filename: 'Old budget.zip' })).toBe('ZIP')
  const parcel = (fields: Partial<ShipmentHighlight>): ShipmentHighlight => ({ kind: 'shipment', carrier: 'Parcelway', status: 'In transit', source: 'ai', confidence: 'supported', evidence: [], ...fields })
  expect(shipmentWhen(parcel({ expectedAt: { iso: '2026-12-07T15:00:00', zone: 'Europe/Copenhagen' } }), now)).toBe('Expected Today by 15:00')
  expect(shipmentWhen(parcel({ status: 'Delivered', deliveredAt: { iso: '2026-12-06' } }), now)).toBe('Delivered Yesterday')
  expect(shipmentWhen(parcel({}), now)).toBe('')
  expect(rowHighlights({ id: 1 })).toEqual([])
})

test('an invitation shows a date block, when and where, and answers that open it', async () => {
  const app = await openCards()
  await scrollTo(app, 'id:highlights-105')
  expect(app.texts()).toContain('Dinner by the harbour')
  expect(app.texts()).toContain('Thu 10 Dec · 19:00–21:30')
  expect(app.texts()).toContain('Harbour Kitchen, Pier 4')
  expect(app.texts()).toContain('DEC')
  await app.press('id:rsvp-105-0-maybe')
  await app.waitUntil(() => readout(app, 'reader') === '105')
})

test('picture attachments show as thumbnails with a count of the rest', async () => {
  const app = await openCards()
  await scrollTo(app, 'id:highlight-photos-112')
  await app.waitFor('label:Picture Opening 01.jpg')
  expect(app.shows('label:Picture Opening 02.jpg')).toBe(true)
  expect(app.shows('label:Picture Press detail.png')).toBe(true)
  expect(app.shows('label:1 more picture')).toBe(true)
  await app.press('label:Picture Press detail.png')
  await app.waitUntil(() => readout(app, 'reader') === '112')
})

test('files show as tiles with their type and size', async () => {
  const app = await openCards()
  await scrollTo(app, 'id:highlight-files-113')
  expect(app.shows('id:highlight-file-113-0')).toBe(true)
  expect(app.texts()).toContain('Spring budget.xlsx')
  expect(app.texts()).toContain('XLSX · 47 KB')
  expect(app.texts()).toContain('PDF · 305 KB')
  expect(app.shows('label:2 more files')).toBe(true)
  // The second tile may sit past the row's scrolled edge on a real host: the first is always in view.
  await app.press('id:highlight-file-113-0')
  await app.waitUntil(() => readout(app, 'reader') === '113')
})

test('a calendar invitation keeps its event and its file', async () => {
  const app = await openCards()
  await scrollTo(app, 'id:highlights-114')
  expect(app.texts()).toContain('Studio review')
  expect(app.texts()).toContain('Thu 10 Dec · 14:00–15:00')
  expect(app.texts()).toContain('invite.ics')
})

test('parcels in an open bundle show their delivery state', async () => {
  const app = await openCards()
  await app.press('id:bundle-toggle-2026-12-07-3')
  await app.waitFor('id:highlights-101')
  expect(app.texts()).toContain('Out for delivery')
  expect(app.texts()).toContain('Parcelway · Expected Today by 15:00')
  expect(app.shows('label:Step 3 of 4')).toBe(true)
  expect(app.texts()).toContain('In transit')
})

test('a phone keeps highlights inside the swipeable card', async () => {
  const app = await openCards(390, 844)
  await scrollTo(app, 'id:highlights-105')
  expect(app.shows('id:rsvp-105-0-yes')).toBe(true)
})

test('a shipment with a tracking number offers to copy it, and a closed bundle shows its newest highlight', async () => {
  const app = await open('../App.tsx', { width: 1440, height: 1200 })
  await app.setViewport(1440, 1200)
  await app.waitFor('id:cards-inbox')
  // The Orders bundle is closed; its newest member is out for delivery.
  await app.waitFor('text:Out for delivery')
  await app.press('label:Copy tracking number RR123456785DK')
  await app.waitFor('text:Tracking number copied')
})

test('orders, bills, reservations and trips each get their own tile; an unknown kind is skipped', async () => {
  // A normal window height: j steps through the cards and the list keeps the open one in view. Scrolling
  // a tall window there instead drags hundreds of points a frame at a time and nears the time limit.
  const app = await openAt('../App.tsx', 'id:cards-inbox')
  const stepTo = async (selector: string) => {
    for (let i = 0; i < 40 && !app.shows(selector); i++) await app.keyboard.press('j')
    await app.waitFor(selector)
  }
  // A kind the cards have no tile for yet is left out rather than drawn as another.
  expect(knownHighlightKinds.has('parking')).toBe(false)
  for (const kind of ['event', 'documents', 'shipment', 'order', 'bill', 'reservation', 'travel']) expect(knownHighlightKinds.has(kind)).toBe(true)
  // The order sits in the Orders bundle.
  await app.press('id:bundle-toggle-2026-12-07-3')
  await stepTo('label:Order from Kettle & Co, Confirmed')
  // The bill sits in Tuesday's Finance bundle, under a newer statement.
  await stepTo('id:bundle-toggle-2026-12-01-5')
  await app.press('id:bundle-toggle-2026-12-01-5')
  await stepTo('label:Bill from City Utilities, €64.20, Autopay Tue 15 Dec')
  await stepTo('text:Copenhagen → Stockholm')
  await stepTo('text:Harbour Kitchen')
  expect(app.texts()).toContain('4 people')
})
