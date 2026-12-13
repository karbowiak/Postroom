// Inbox card highlights over the grouped mail contract, ported from the reference's
// app/utils/mail-highlight.ts. Covers all seven contract kinds: event, documents, shipment,
// order, bill, reservation and travel.
import type { ImageAsset } from 'nsh/types'
import type { Schemas } from '../api/client'
import { shortMonths } from './format'
import { addDays, daySerial, partsClock, partsDay, shortWeekdays, wallToUtcMs, zonedParts } from './time'

export type MailHighlight = Schemas['MailHighlight']
export type EventHighlight = Extract<MailHighlight, { kind: 'event' }>
export type DocumentsHighlight = Extract<MailHighlight, { kind: 'documents' }>
export type ShipmentHighlight = Extract<MailHighlight, { kind: 'shipment' }>
export type OrderHighlight = Extract<MailHighlight, { kind: 'order' }>
export type BillHighlight = Extract<MailHighlight, { kind: 'bill' }>
export type ReservationHighlight = Extract<MailHighlight, { kind: 'reservation' }>
export type TravelHighlight = Extract<MailHighlight, { kind: 'travel' }>
export type HighlightMoney = Schemas['HighlightMoney']
export type HighlightDate = Schemas['HighlightDate']
export type DocumentFile = Schemas['DocumentFile']
export type ShipmentStatus = Schemas['ShipmentStatus']

/** The highlights of a card or bundle lead, when the row carries any. */
export function rowHighlights(row: object): MailHighlight[] {
  return 'highlights' in row && Array.isArray(row.highlights) ? row.highlights as MailHighlight[] : []
}

const dateOnly = /^\d{4}-\d{2}-\d{2}$/
const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i

/**
 * A highlight date on the display clock. A date alone has no clock; a wall time without a zone keeps
 * its values, and one with a zone or an offset moves to the display zone.
 */
export function highlightMoment({ iso, zone }: HighlightDate): { day: string; clock: string } | null {
  if (dateOnly.test(iso)) return { day: iso, clock: '' }
  if (zoned.test(iso)) {
    const p = zonedParts(iso)
    return p && { day: partsDay(p), clock: partsClock(p) }
  }
  const wall = Date.parse(`${iso}Z`)
  if (!Number.isFinite(wall)) return null
  let p = zonedParts(wall, 'UTC')
  try {
    if (zone) p = zonedParts(wallToUtcMs(wall, zone))
  } catch {
    // An unknown zone keeps the sender's wall time.
  }
  return p && { day: partsDay(p), clock: partsClock(p) }
}

/** "Wed 9 Dec", with the year when it is not this year. */
function shortDay(day: string, today: string) {
  const [year, month, date] = day.split('-')
  const short = `${shortWeekdays[new Date(daySerial(day) * 86_400_000).getUTCDay()]} ${Number(date)} ${shortMonths[Number(month) - 1]}`
  return year === today.slice(0, 4) ? short : `${short} ${year}`
}

const todayOf = (now: number) => { const p = zonedParts(now); return p ? partsDay(p) : '' }

/** Today, Tomorrow and Yesterday by name, else the short date. */
export function highlightDay(day: string, now: number) {
  const today = todayOf(now) || day
  const ahead = daySerial(day) - daySerial(today)
  if (ahead === 0) return 'Today'
  if (ahead === 1) return 'Tomorrow'
  if (ahead === -1) return 'Yesterday'
  return shortDay(day, today)
}

/** "Sat 12 Dec · 18:30–21:00", or a span of days. An all-day end is exclusive. */
export function highlightWhen(start: HighlightDate, end: HighlightDate | null | undefined, now: number) {
  const from = highlightMoment(start)
  if (!from) return ''
  const first = highlightDay(from.day, now) + (from.clock ? ` · ${from.clock}` : '')
  const to = end && highlightMoment(end)
  if (!to) return first
  if (!from.clock && !to.clock) {
    const last = addDays(to.day, -1)
    return last > from.day ? `${first} – ${highlightDay(last, now)}` : first
  }
  if (to.day === from.day) return to.clock ? `${first}–${to.clock}` : first
  return `${first} – ${highlightDay(to.day, now)}${to.clock ? ` · ${to.clock}` : ''}`
}

/** The calendar block of an event tile: "DEC", "12", "Sat". */
export function dateBlock(start: HighlightDate) {
  const moment = highlightMoment(start)
  if (!moment) return null
  const [, month, date] = moment.day.split('-')
  return { month: shortMonths[Number(month) - 1]!.toUpperCase(), day: String(Number(date)), weekday: shortWeekdays[new Date(daySerial(moment.day) * 86_400_000).getUTCDay()]! }
}

/** An iCalendar STATUS of CANCELLED, or one a sender spelled out. */
export const eventCancelled = (event: EventHighlight) => /cancel/i.test(event.status ?? '')

/** The contract's shipment states in delivery order. */
export const shipmentSteps: readonly ShipmentStatus[] = ['Shipped', 'In transit', 'Out for delivery', 'Delivered']

/** "Expected Tomorrow", "Delivered Today", or nothing without a date. */
export function shipmentWhen(shipment: ShipmentHighlight, now: number) {
  const delivered = shipment.status === 'Delivered' || Boolean(shipment.deliveredAt)
  const date = delivered ? shipment.deliveredAt ?? shipment.expectedAt : shipment.expectedAt
  const moment = date && highlightMoment(date)
  if (!moment) return ''
  return `${delivered ? 'Delivered' : 'Expected'} ${highlightDay(moment.day, now)}${moment.clock && !delivered ? ` by ${moment.clock}` : ''}`
}

export type FileKind = 'pdf' | 'image' | 'document' | 'spreadsheet' | 'archive' | 'calendar' | 'other'

/** The family of a file by its MIME type, then its extension. */
export function fileKind(type: string, filename: string): FileKind {
  const mime = type.toLowerCase()
  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (mime.startsWith('image/')) return 'image'
  if (mime === 'text/calendar' || ext === 'ics') return 'calendar'
  if (/spreadsheet|excel|csv/.test(mime) || ['xls', 'xlsx', 'csv', 'ods', 'numbers'].includes(ext)) return 'spreadsheet'
  if (/zip|compressed|tar|rar|7z/.test(mime) || ['zip', 'gz', 'tgz', 'rar', '7z'].includes(ext)) return 'archive'
  if (/word|document|text\/|rtf|presentation|powerpoint/.test(mime) || ['doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'pages', 'ppt', 'pptx', 'key'].includes(ext)) return 'document'
  return 'other'
}

/** "PDF", "DOCX": the extension, or the MIME subtype without one. */
export function fileTypeLabel(file: Pick<DocumentFile, 'type' | 'filename'>) {
  const ext = file.filename.match(/\.([A-Za-z0-9]{1,6})$/)?.[1]
  if (ext) return ext.toUpperCase()
  const subtype = file.type.split('/')[1] ?? ''
  return (subtype.replace(/^(x-|vnd\.)/, '').split(/[.+-]/)[0] || 'File').toUpperCase()
}


/** The raster types the card image routes thumbnail (`/api/messages/{id}/card-images`). */
const photoTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])
export const isCardPhoto = (file: Pick<DocumentFile, 'type'>) => photoTypes.has(file.type.toLowerCase())

/** Whether two JSON-shaped values hold the same data: highlights compare by content, not identity. */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false
  const keysA = Object.keys(a), keysB = Object.keys(b)
  return keysA.length === keysB.length
    && keysA.every(key => sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
}

/** Where a card thumbnail loads from: a URL or asset, or (native hosts) a `data:` URL fetched with the session. */
export type CardImageSource = (messageId: number, image: string) => string | ImageAsset | Promise<string>

/** The backend's thumbnail route for a card image. */
export const cardImagePath = (messageId: number, image: string) => `/api/messages/${messageId}/card-images/${encodeURIComponent(image)}`

/** The backend route, same-origin on the web (`Image` sends the browser's session cookie). */
const apiImageSource: CardImageSource = cardImagePath
let imageSource = apiImageSource

/**
 * Sets where card thumbnails load from. The fixture backend sets bundled pictures: its transport
 * carries JSON, not the image route's bytes, and `Image` loads URLs itself.
 */
export function setCardImageSource(source: CardImageSource | null) {
  imageSource = source ?? apiImageSource
}

export const cardImageSrc = (messageId: number, image: string) => imageSource(messageId, image)

/** The highlight kinds the cards draw; a kind added later is skipped until it has a tile. */
export const knownHighlightKinds: ReadonlySet<string> = new Set(['event', 'documents', 'shipment', 'order', 'bill', 'reservation', 'travel'])

/**
 * "€38.35" or "38.35 SEK": the source's decimal string with its currency, without a floating-point
 * round trip for the digits. The symbol comes from Intl where it knows the currency.
 */
export function formatMoney(money: HighlightMoney) {
  const [whole = '0', fraction = ''] = money.amount.split('.')
  const digits = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + fraction.padEnd(2, '0')
  try {
    const parts = new Intl.NumberFormat('en-GB', { style: 'currency', currency: money.currency }).formatToParts(0)
    const symbol = parts.find(part => part.type === 'currency')?.value
    if (symbol && symbol !== money.currency) return symbol + digits
  } catch { /* an unknown currency code: name it */ }
  return `${digits} ${money.currency}`
}

/** "Due Tue 15 Dec", "Paid Today", "Autopay", or the bare status. */
export function billWhen(bill: BillHighlight, now: number) {
  const date = bill.status === 'paid' ? bill.paidAt : bill.dueAt
  const moment = date && highlightMoment(date)
  const label = { due: 'Due', paid: 'Paid', refunded: 'Refunded', autopay: 'Autopay' }[bill.status]
  return moment && bill.status !== 'refunded' ? `${label} ${highlightDay(moment.day, now)}` : label
}

/** A leg as "CPH → OSL · Tue 15 Dec · 08:15–09:20". */
export function legWhen(leg: Schemas['HighlightLeg'], now: number) {
  return highlightWhen(leg.departure, leg.arrival, now)
}

/** Status words for orders and bookings, in sentence case. */
export const orderStatusLabel: Record<Schemas['OrderStatus'], string> = {
  pending: 'Pending', confirmed: 'Confirmed', processing: 'Processing', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled', returned: 'Returned',
}
export const bookingStatusLabel: Record<Schemas['BookingStatus'], string> = {
  pending: 'Pending', confirmed: 'Confirmed', changed: 'Changed', cancelled: 'Cancelled',
}
