import ICAL from 'ical.js'
import type { ParsedMail } from 'mailparser'
import { z } from 'zod'
import type { MailHighlight } from '../../shared/mail-highlight'
import { fileAttachments } from '../../shared/mail'
import { cardDate, cardText, validatedHighlight } from './mail-card-validation'

const attachment = z.object({
  filename: z.string(),
  contentType: z.string(),
  size: z.int().nonnegative(),
  index: z.int().nonnegative(),
  inline: z.boolean().optional(),
})

export function extractDocumentHighlight(metadata: unknown): MailHighlight | undefined {
  if (!Array.isArray(metadata)) return
  const files = fileAttachments(
    metadata.flatMap(value => {
      const parsed = attachment.safeParse(value)
      if (!parsed.success) return []
      const part = parsed.data
      const type = part.contentType.toLowerCase().split(';')[0]!.trim()
      if (!/^[a-z0-9+.-]{1,48}\/[a-z0-9+.-]{1,48}$/.test(type)) return []
      return [
        {
          filename: cardText(part.filename, 180) ?? 'attachment',
          type,
          size: part.size,
          partIndex: part.index,
          inline: part.inline,
        },
      ]
    }),
  ).sort((a, b) => a.partIndex - b.partIndex)
  return validatedHighlight({
    kind: 'documents',
    source: 'attachments',
    confidence: 'confirmed-source',
    evidence: files.slice(0, 3).map(file => `parts:${file.partIndex}`),
    count: files.length,
    files: files.slice(0, 3).map(({ inline: _inline, ...file }) => file),
  })
}

function calendarDate(event: ICAL.Component, name: string) {
  const property = event.getFirstProperty(name)
  // jCal has the normalized wall time. Reading it avoids global timezone lookup.
  return cardDate(property?.toJSON()[3], property?.getParameter('tzid'))
}

function extractCalendar(document: string, part: number) {
  try {
    const cal = new ICAL.Component(ICAL.parse(document))
    if (cal.name !== 'vcalendar') return []
    const method = cal.getFirstPropertyValue('method')
    if (method === 'REPLY' || method === 'COUNTER' || method === 'DECLINECOUNTER') return []
    return cal
      .getAllSubcomponents('vevent')
      .slice(0, 16)
      .flatMap((event, index) => {
        const state = event.getFirstPropertyValue('status')
        const cancelled = method === 'CANCEL' || state === 'CANCELLED'
        const result = validatedHighlight({
          kind: 'event',
          source: 'calendar',
          confidence: 'confirmed-source',
          evidence: [`ical:${part * 16 + index}`],
          title: cardText(event.getFirstPropertyValue('summary')),
          location: cardText(event.getFirstPropertyValue('location')),
          start: calendarDate(event, 'dtstart'),
          end: calendarDate(event, 'dtend'),
          status: cancelled ? 'Cancelled' : cardText(state, 36),
        })
        return result ? [result] : []
      })
  } catch {
    // A malformed invitation must never fail a mail sync.
    return []
  }
}

export function captureCardSources(parsed: Pick<ParsedMail, 'attachments' | 'headers'>) {
  const calendars: MailHighlight[] = []
  let parts = 0
  for (const [index, attachment] of parsed.attachments.entries()) {
    const type = attachment.contentType.split(';')[0]?.toLowerCase()
    if (type !== 'text/calendar' && !/\.ics$/i.test(attachment.filename || '')) continue
    if (++parts > 4) break
    if (attachment.content.length > 128 * 1024) continue
    const document = attachment.content.toString('utf8').replace(/^\uFEFF/, '')
    if (!/^BEGIN:VCALENDAR\r?\n/i.test(document)) continue
    calendars.push(...extractCalendar(document, index))
  }
  return {
    calendars: calendars.slice(0, 4),
    listMail: ['list-id', 'list-post', 'list-unsubscribe'].some(header => parsed.headers.has(header)),
  }
}
