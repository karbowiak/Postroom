import { details, element, formatDate, resultList, string } from './elements'

function eventTime(event: Record<string, unknown>) {
  const start = string(event.start)
  const end = string(event.end)
  if (event.allDay) {
    const first = start.slice(0, 10)
    const last = new Date(Date.parse(end.slice(0, 10)) - 86400000)
    const inclusiveEnd = Number.isFinite(+last) ? last.toISOString().slice(0, 10) : first
    return `${first === inclusiveEnd ? first : `${first} – ${inclusiveEnd}`} · All day`
  }
  if (event.floating) return `${start.replace('T', ' ')} – ${end.replace('T', ' ')} · Floating time`
  return `${formatDate(start)} – ${formatDate(end)}`
}

function eventRow(event: Record<string, unknown>) {
  return element(
    'li',
    'row',
    element('p', 'meta', eventTime(event)),
    element('h2', '', string(event.summary) || '(Untitled event)'),
    ...details('Location', [string(event.location)].filter(Boolean)),
    ...details('Calendar', [string(event.calendar)].filter(Boolean)),
  )
}

export const render = (data: Record<string, unknown>) =>
  resultList(data, 'events', 'No events in this range.', eventRow)
