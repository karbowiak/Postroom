// Cards inbox helpers over the grouped mail contract, ported from the reference's
// app/utils/inbox-cards.ts and the triage labels in app/composables/useInboxTriage.ts.
import type { Schemas } from '../api/client'
import { formatCount, months, plural } from './format'
import { daySerial, weekdays, zonedClock, zonedParts } from './time'

export type GroupedMailPage = Schemas['GroupedMailPage']
export type InboxDay = Schemas['GroupedDay']
export type InboxRow = InboxDay['rows'][number]
export type InboxBundle = Extract<InboxRow, { kind: 'bundle' }>
export type GroupedMessage = Schemas['GroupedMessage']
export type CardTag = Schemas['CardTag']
export type MailTriageStatus = Schemas['MailTriageStatus']
export type TriageScope = Schemas['MailTriagePreviewRequest']

/** A bundle is one winning tag on one local day. */
export const bundleKey = (day: string, tagId: number) => `${day}:${tagId}`

/** Today, Yesterday, a weekday within the last week, then "Mon 30 Nov", with the year when it differs. */
export function inboxDayLabel(day: string, now: number) {
  const today = zonedParts(now)
  if (!today) return day
  const serial = daySerial(day)
  const age = today.serial - serial
  const [year, month, date] = day.split('-')
  if (age === 0) return 'Today'
  if (age === 1) return 'Yesterday'
  const weekday = weekdays[new Date(serial * 86_400_000).getUTCDay()]!
  if (age > 1 && age < 7) return weekday
  const short = `${weekday.slice(0, 3)} ${Number(date)} ${months[Number(month) - 1]!.slice(0, 3)}`
  return Number(year) === today.year ? short : `${short} ${year}`
}

/** The full date, for confirmations about a past day: "Friday 4 December 2026". */
export function inboxDayDate(day: string) {
  const [year, month, date] = day.split('-')
  return `${weekdays[new Date(daySerial(day) * 86_400_000).getUTCDay()]} ${Number(date)} ${months[Number(month) - 1]} ${year}`
}

/** "7 messages, 3 unread" under a day label. */
export function dayCount(day: Pick<InboxDay, 'total' | 'unread'>) {
  const total = plural(day.total, 'message')
  return day.unread ? `${total}, ${formatCount(day.unread)} unread` : total
}

/** Rows sit under their day, so they show the clock time in the display zone. */
export const cardTime = (date: string) => zonedClock(date)

/** "2 new" while a bundle has unread mail, else its total. */
export function bundleCountLabel(bundle: Pick<InboxBundle, 'total' | 'unread'>) {
  return bundle.unread ? `${formatCount(bundle.unread)} new` : formatCount(bundle.total)
}

/** What assistive technology hears for a bundle's counts. */
export function bundleCountDescription(bundle: Pick<InboxBundle, 'total' | 'unread'>) {
  return dayCount(bundle)
}

// The six starter tags and the optional tag library (shared/tag-library.ts) have icons; a custom tag uses the generic one.
const tagIconNames: Record<string, string> = {
  personal: 'user-round', work: 'briefcase', travel: 'plane', purchases: 'shopping-bag', finance: 'landmark', newsletters: 'newspaper',
  'action needed': 'circle-alert', bills: 'receipt-text', deliveries: 'package', security: 'shield-alert', government: 'landmark',
  home: 'house', health: 'heart-pulse', events: 'ticket', jobs: 'briefcase', promotions: 'tag', social: 'users',
  notifications: 'bell', subscriptions: 'repeat', developer: 'code', education: 'graduation-cap', contracts: 'file-signature',
}

/** The Lucide icon name of a tag. */
export const tagIconName = (name: string) => tagIconNames[name.toLowerCase()] ?? 'tag'

export { mailPreview } from './mail'

/**
 * Joins grouped pages. A day that continues from the previous page adds its rows to the same section;
 * its totals are the whole day's on every page.
 */
export function mergeGroupedDays(pages: readonly (readonly InboxDay[])[]) {
  const days: InboxDay[] = []
  for (const page of pages) {
    for (const day of page) {
      const last = days.at(-1)
      if (last && last.day === day.day) days[days.length - 1] = { ...last, rows: [...last.rows, ...day.rows] }
      else days.push(day)
    }
  }
  return days
}

/** Counts each day once: the list header's "7 messages on 5 days, 3 unread". */
export function cardPageTotals(days: readonly InboxDay[]) {
  const unique = new Map(days.map(day => [day.day, day]))
  let total = 0
  let unread = 0
  for (const day of unique.values()) {
    total += day.total
    unread += day.unread
  }
  return { days: unique.size, total, unread }
}

export function cardSummary(days: readonly InboxDay[]) {
  const totals = cardPageTotals(days)
  const line = `${plural(totals.total, 'message')} on ${plural(totals.days, 'day')}`
  return totals.unread ? `${line}, ${formatCount(totals.unread)} unread` : line
}

/** The messages a reader can step through: single rows and expanded bundle members, in display order. */
export function visibleCardMessages(days: readonly InboxDay[], members: (day: string, tagId: number) => readonly GroupedMessage[] | undefined) {
  const rows: GroupedMessage[] = []
  for (const day of days) {
    for (const row of day.rows) {
      if (row.kind === 'message') rows.push(row.message)
      else rows.push(...(members(day.day, row.tag.id) ?? []))
    }
  }
  return rows
}

/** One entry of the virtualized cards list: a day header, a message card or a bundle card. */
export type CardItem =
  | { kind: 'day'; key: string; day: InboxDay }
  | { kind: 'message'; key: string; day: InboxDay; message: GroupedMessage }
  | { kind: 'bundle'; key: string; day: InboxDay; bundle: InboxBundle }

export function cardItems(days: readonly InboxDay[]): CardItem[] {
  const items: CardItem[] = []
  for (const day of days) {
    items.push({ kind: 'day', key: 'd:' + day.day, day })
    for (const row of day.rows) {
      items.push(row.kind === 'message'
        ? { kind: 'message', key: 'm:' + row.message.placementId, day, message: row.message }
        : { kind: 'bundle', key: 'b:' + bundleKey(day.day, row.tag.id), day, bundle: row })
    }
  }
  return items
}

/** What the Mark all done review names: a day ("Today") and, for a bundle, its tag. */
export type TriageTarget = { day: string; dayLabel: string; bundle?: string }

/** "Archive 12 unstarred messages from Today", or with the bundle: "… Orders messages …". */
export function triageLabel(value: number, target: TriageTarget) {
  const what = target.bundle ? `${formatCount(value)} unstarred ${target.bundle} ${value === 1 ? 'message' : 'messages'}` : plural(value, 'unstarred message')
  return `Archive ${what} from ${target.dayLabel}`
}

/** The line after a run, such as "11 archived · 1 changed since review". */
export function triageOutcome(status: Pick<MailTriageStatus, 'archived' | 'skipped' | 'failed' | 'uncertain'>) {
  return [
    `${formatCount(status.archived)} archived`,
    status.skipped ? `${formatCount(status.skipped)} changed since review` : '',
    status.failed ? `${formatCount(status.failed)} failed` : '',
    status.uncertain ? `${formatCount(status.uncertain)} waiting for the server` : '',
  ].filter(Boolean).join(' · ')
}

export { plural as countLabel }
