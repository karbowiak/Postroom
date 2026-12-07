import type { TagColor } from '../../shared/tag-library'
import { mailFileKind, mailFileKindIcons } from '../../shared/mail-files'
import type {
  BillHighlight,
  HighlightDate,
  HighlightMoney,
  MailHighlight,
  OrderHighlight,
  ShipmentHighlight,
  TravelHighlight,
} from '../../shared/mail-highlight'
import { addDays, zonedToIso } from './calendar'
import { formatFileSize } from './files'
import { DISPLAY_ZONE, hasTimeZone, shortMonth, weekdays, zonedParts } from './time'

/** What one highlight inset shows: a title line and a detail line in the family's icon and colour. */
export type HighlightView = {
  icon: string
  color: TagColor
  title: string
  detail: string
  /** A short state after the detail; `warn` marks one that needs attention. */
  note?: string
  warn?: boolean
}

/** The message's highlight, once the grouped inbox page carries one. */
export function messageHighlight(row: object): MailHighlight | null {
  return 'highlight' in row && row.highlight ? (row.highlight as MailHighlight) : null
}

const serial = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000
const dateOnly = /^\d{4}-\d{2}-\d{2}$/

/** A wall time in `zone` as an instant: two passes settle the offset, as `zonedToIso` does. */
function wallInstant(wall: number, zone: string) {
  let guess = wall
  for (let pass = 0; pass < 2; pass++) {
    const shown = zonedParts(guess, zone)
    if (!shown) return wall
    guess += wall - Date.parse(`${shown.date}T${shown.clock}:00Z`)
  }
  return guess
}

/**
 * A highlight date on the display clock. A date alone has no clock; a wall time without a zone keeps
 * its values, and one with a zone moves to the display zone.
 */
export function highlightMoment({ iso, zone }: HighlightDate) {
  if (dateOnly.test(iso)) return { day: iso, clock: '' }
  if (hasTimeZone(iso)) {
    const parts = zonedParts(iso)
    return parts && { day: parts.date, clock: parts.clock }
  }
  const wall = Date.parse(`${iso}Z`)
  if (!Number.isFinite(wall)) return null
  let parts = zonedParts(wall, 'UTC')
  try {
    if (zone && zone !== DISPLAY_ZONE) parts = zonedParts(wallInstant(wall, zone))
  } catch {
    // An unknown zone keeps the sender's wall time.
  }
  return parts && { day: parts.date, clock: parts.clock }
}

/** "Wed 9 Dec", with the year when it is not this year. */
function shortDay(day: string, today: string) {
  const [year, month, date] = day.split('-')
  const weekday = weekdays[new Date(serial(day) * 86_400_000).getUTCDay()]!.slice(0, 3)
  const short = `${weekday} ${Number(date)} ${shortMonth(month!)}`
  return year === today.slice(0, 4) ? short : `${short} ${year}`
}

/** Today and Tomorrow by name, else the short date. */
export function highlightDay(day: string, referenceTime: number) {
  const today = zonedParts(referenceTime)?.date ?? day
  const ahead = serial(day) - serial(today)
  if (ahead === 0) return 'Today'
  if (ahead === 1) return 'Tomorrow'
  return shortDay(day, today)
}

/** "Sat 12 Dec · 18:30–21:00", or a span of days. An all-day end is exclusive. */
export function highlightWhen(start: HighlightDate, end: HighlightDate | undefined, referenceTime: number) {
  const from = highlightMoment(start)
  if (!from) return ''
  const first = highlightDay(from.day, referenceTime) + (from.clock ? ` · ${from.clock}` : '')
  const to = end && highlightMoment(end)
  if (!to) return first
  if (!from.clock && !to.clock) {
    const last = addDays(to.day, -1)
    return last > from.day ? `${first} – ${highlightDay(last, referenceTime)}` : first
  }
  if (to.day === from.day) return to.clock ? `${first}–${to.clock}` : first
  return `${first} – ${highlightDay(to.day, referenceTime)}${to.clock ? ` · ${to.clock}` : ''}`
}

/** "in 3 days", "today", "overdue by 2 days": how far a due date is from today. */
export function dueNote(due: HighlightDate, referenceTime: number) {
  const moment = highlightMoment(due)
  const today = zonedParts(referenceTime)?.date
  if (!moment || !today) return null
  const ahead = serial(moment.day) - serial(today)
  const days = (count: number) => `${count} ${count === 1 ? 'day' : 'days'}`
  if (ahead < 0) return { text: `overdue by ${days(-ahead)}`, warn: true }
  if (ahead === 0) return { text: 'today', warn: true }
  if (ahead === 1) return { text: 'tomorrow', warn: true }
  return { text: `in ${days(ahead)}`, warn: false }
}

/** An amount in its currency; an unknown currency code follows the number. */
export function formatMoney({ amount, currency }: HighlightMoney) {
  const value = Number(amount)
  if (!Number.isFinite(value)) return `${amount} ${currency}`.trim()
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(value)
  } catch {
    return `${value.toLocaleString('en-GB')} ${currency}`.trim()
  }
}

/** "OrderInTransit" or "http://schema.org/OutForDelivery" as "In transit" and "Out for delivery". */
export function statusLabel(status: string | undefined) {
  if (!status) return ''
  const words = status
    .replace(/^https?:\/\/schema\.org\//i, '')
    .replace(/^(Order|Reservation|Event|Parcel)(?=[A-Z])/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const joined = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' · ')
const attention = /cancel|return|refund|fail|delay|problem/i

function orderView(order: OrderHighlight): HighlightView {
  const more = order.otherItems ? ` +${order.otherItems} more` : ''
  const item =
    order.item && `${order.quantity && order.quantity > 1 ? `${order.quantity} × ` : ''}${order.item}`
  const status = statusLabel(order.status)
  return {
    icon: 'i-lucide-shopping-bag',
    color: 'emerald',
    title: order.merchant,
    detail: joined(item && item + more, order.total && formatMoney(order.total)),
    ...(attention.test(status) ? { note: status, warn: true } : {}),
  }
}

function shipmentView(shipment: ShipmentHighlight, referenceTime: number): HighlightView {
  const status = statusLabel(shipment.status) || (shipment.deliveredAt ? 'Delivered' : 'On its way')
  const date = shipment.deliveredAt ?? shipment.expectedAt
  const moment = date && highlightMoment(date)
  const when = moment
    ? `${shipment.deliveredAt ? '' : 'expected '}${highlightDay(moment.day, referenceTime)}`
    : ''
  return {
    icon: 'i-lucide-package',
    color: 'teal',
    title: shipment.item || shipment.carrier || 'Parcel',
    ...(attention.test(status)
      ? { detail: joined(shipment.item && shipment.carrier, when), note: status, warn: true }
      : { detail: joined(shipment.item && shipment.carrier, status, when) }),
  }
}

const billStates: Record<BillHighlight['status'], string> = {
  due: 'Due',
  paid: 'Paid',
  refunded: 'Refunded',
  autopay: 'Autopay',
}

function billView(bill: BillHighlight, referenceTime: number): HighlightView {
  const date = bill.status === 'due' || bill.status === 'autopay' ? bill.dueAt : bill.paidAt
  const moment = date && highlightMoment(date)
  const today = zonedParts(referenceTime)?.date ?? ''
  const state = billStates[bill.status] + (moment ? ` ${shortDay(moment.day, today)}` : '')
  const due = bill.status === 'due' && bill.dueAt ? dueNote(bill.dueAt, referenceTime) : null
  return {
    icon: 'i-lucide-receipt-text',
    color: 'orange',
    title: bill.issuer,
    detail: joined(bill.amount && formatMoney(bill.amount), state),
    ...(due ? { note: due.text, warn: due.warn } : {}),
  }
}

const travelIcons: Record<TravelHighlight['travelType'], string> = {
  flight: 'i-lucide-plane',
  train: 'i-lucide-train-front',
  bus: 'i-lucide-bus',
}

function travelView(travel: TravelHighlight, referenceTime: number): HighlightView {
  const [leg] = travel.legs
  const route = leg?.origin && leg.destination ? `${leg.origin} → ${leg.destination}` : ''
  const service = joined(leg?.operator, leg?.serviceNumber).replace(' · ', ' ')
  const more = travel.legs.length - 1
  return {
    icon: travelIcons[travel.travelType],
    color: 'sky',
    title: route || service || 'Trip',
    detail: joined(leg && highlightWhen(leg.departure, undefined, referenceTime), route && service),
    ...(more > 0 ? { note: `+${more} ${more === 1 ? 'leg' : 'legs'}` } : {}),
  }
}

const reservationIcons = {
  restaurant: 'i-lucide-utensils',
  hotel: 'i-lucide-bed-double',
  other: 'i-lucide-calendar-check',
}

/** The facts that matter most for each kind, in at most two lines. */
export function highlightView(highlight: MailHighlight, referenceTime: number): HighlightView {
  switch (highlight.kind) {
    case 'order':
      return orderView(highlight)
    case 'shipment':
      return shipmentView(highlight, referenceTime)
    case 'bill':
      return billView(highlight, referenceTime)
    case 'travel':
      return travelView(highlight, referenceTime)
    case 'event':
      return {
        icon: 'i-lucide-calendar',
        color: 'fuchsia',
        title: highlight.title,
        detail: joined(highlightWhen(highlight.start, highlight.end, referenceTime), highlight.location),
      }
    case 'reservation': {
      const party = highlight.partySize
        ? `${highlight.partySize} ${highlight.partySize === 1 ? 'guest' : 'guests'}`
        : ''
      return {
        icon: reservationIcons[highlight.reservationType],
        color: 'fuchsia',
        title: highlight.name,
        detail: joined(
          highlightWhen(highlight.start, highlight.end, referenceTime),
          party,
          highlight.location,
        ),
      }
    }
    case 'documents': {
      const [file] = highlight.files
      const more = highlight.count - 1
      return {
        icon: file ? mailFileKindIcons[mailFileKind(file.type, file.filename)] : 'i-lucide-paperclip',
        color: 'blue',
        title: file?.filename || `${highlight.count} files`,
        detail: joined(
          file && formatFileSize(file.size),
          more > 0 && `+${more} ${more === 1 ? 'file' : 'files'}`,
        ),
      }
    }
  }
}

/** What a highlight's action asks the inbox to open. */
export type HighlightAction =
  | { kind: 'calendar'; fields: NonNullable<ReturnType<typeof highlightEventFields>> }
  | { kind: 'preview'; file: { index: number; filename: string; contentType: string; size: number } }

/** The fields the event editor starts from for an event or a reservation. */
export function highlightEventFields(highlight: MailHighlight) {
  if (highlight.kind !== 'event' && highlight.kind !== 'reservation') return null
  const from = highlightMoment(highlight.start)
  if (!from) return null
  const to = highlight.end && highlightMoment(highlight.end)
  const allDay = !from.clock
  const start = allDay ? from.day : zonedToIso(from.day, from.clock)
  let end: string
  if (allDay) end = to && to.day > from.day ? to.day : addDays(from.day, 1)
  else if (to?.clock) end = zonedToIso(to.day, to.clock)
  else end = new Date(Date.parse(start) + 3_600_000).toISOString()
  return {
    summary: highlight.kind === 'event' ? highlight.title : highlight.name,
    location: highlight.location ?? '',
    description: '',
    allDay,
    start,
    end,
  }
}
