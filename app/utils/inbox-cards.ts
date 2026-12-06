import { tagLibrary } from '../../shared/tag-library'
import type { GroupedMailMessage, GroupedMailPage, MailSearchResult } from '~/types/api'
import { months, shortMonth, weekdays, zonedParts } from './time'

export type InboxDay = GroupedMailPage['days'][number]
export type InboxRow = InboxDay['rows'][number]
export type InboxBundle = Extract<InboxRow, { kind: 'bundle' }>

/** A bundle is one winning tag on one local day. */
export const bundleKey = (day: string, tagId: number) => `${day}:${tagId}`

const serial = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000

/** Today, Yesterday, a weekday within the last week, then the date. */
export function inboxDayLabel(day: string, referenceTime: number) {
  const today = zonedParts(referenceTime)?.date
  if (!today) return day
  const age = serial(today) - serial(day)
  const [year, month, date] = day.split('-')
  if (age === 0) return 'Today'
  if (age === 1) return 'Yesterday'
  const weekday = weekdays[new Date(serial(day) * 86_400_000).getUTCDay()]!
  if (age > 1 && age < 7) return weekday
  const short = `${weekday.slice(0, 3)} ${Number(date)} ${shortMonth(month!)}`
  return year === today.slice(0, 4) ? short : `${short} ${year}`
}

/** The full date, for `<time>` titles and confirmations about a past day. */
export function inboxDayDate(day: string) {
  const [year, month, date] = day.split('-')
  const weekday = weekdays[new Date(serial(day) * 86_400_000).getUTCDay()]
  return `${weekday} ${Number(date)} ${months[Number(month) - 1]} ${year}`
}

// The six tags every account starts with are not in the optional library.
const starterIcons: Record<string, string> = {
  personal: 'i-lucide-user-round',
  work: 'i-lucide-briefcase',
  travel: 'i-lucide-plane',
  purchases: 'i-lucide-shopping-bag',
  finance: 'i-lucide-landmark',
  newsletters: 'i-lucide-newspaper',
}

/** Rows sit under their day, so they show the clock time in the display zone. */
export function cardTime(date: string) {
  return zonedParts(date)?.clock ?? ''
}

/** Preset tags have icons; a custom tag uses the generic one. */
export function tagIcon(name: string) {
  const key = name.toLowerCase()
  return (
    starterIcons[key] || tagLibrary.find(preset => preset.name.toLowerCase() === key)?.icon || 'i-lucide-tag'
  )
}

/** "2 new" while a bundle has unread mail, else its total. */
export function bundleCountLabel(bundle: Pick<InboxBundle, 'total' | 'unread'>) {
  return bundle.unread ? `${bundle.unread.toLocaleString('en-GB')} new` : bundle.total.toLocaleString('en-GB')
}

/** What assistive technology hears for a bundle's counts. */
export function bundleCountDescription(bundle: Pick<InboxBundle, 'total' | 'unread'>) {
  const total = `${bundle.total.toLocaleString('en-GB')} ${bundle.total === 1 ? 'message' : 'messages'}`
  return bundle.unread ? `${total}, ${bundle.unread.toLocaleString('en-GB')} unread` : total
}

/**
 * The card rows as list summaries, so selection, menus and reader navigation work as in Classic.
 * Card rows carry flags and an attachment marker only; the reader loads the rest.
 */
export function groupedSummary(
  row: GroupedMailMessage,
  folder: string,
): MailSearchResult['messages'][number] {
  return {
    id: row.id,
    score: 0,
    subject: row.subject,
    sender: row.sender,
    recipients: '',
    date: row.date,
    snippet: row.snippet,
    folder,
    mailAccountId: row.mailAccountId,
    flags: [...(row.unread ? [] : ['\\Seen']), ...(row.starred ? ['\\Flagged'] : [])],
    attachments: row.hasAttachments
      ? [{ index: 0, filename: '', contentType: 'application/octet-stream', size: 0, inline: false }]
      : [],
    serverKeywords: [],
    // Enough for the reader header until the full message arrives.
    tags: row.tags.map(tag => ({
      ...tag,
      source: tag.state === 'suggested' ? 'ai' : 'manual',
      model: null,
      score: null,
      reason: null,
      bundle: false,
      updated_at: 0,
    })),
  }
}

/** The messages a reader can step through: single rows and expanded bundle members, in display order. */
export function visibleCardMessages(
  page: GroupedMailPage | null | undefined,
  members: (day: string, tagId: number) => readonly GroupedMailMessage[] | undefined,
) {
  const rows: GroupedMailMessage[] = []
  for (const day of page?.days || []) {
    for (const row of day.rows) {
      if (row.kind === 'message') rows.push(row.message)
      else rows.push(...(members(day.day, row.tag.id) || []))
    }
  }
  return rows
}

/** Counts each day once, even when it continues from an earlier page. */
export function cardPageTotals(page: GroupedMailPage | null | undefined) {
  const days = new Map((page?.days || []).map(day => [day.day, day]))
  let total = 0
  let unread = 0
  for (const day of days.values()) {
    total += day.total
    unread += day.unread
  }
  return { days: days.size, total, unread }
}
