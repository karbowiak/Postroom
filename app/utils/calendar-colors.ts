/** One calendar as the list API returns it. */
export type CalendarSource = {
  id: number
  name: string
  color?: string | null
  accountId?: number | null
  accountLabel?: string | null
}

/** The hue (0–359) of a #RRGGBB colour, or null for greys and unreadable values. */
export function hexHue(color?: string | null) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(color || '')
  if (!match) return null
  const [r, g, b] = match.slice(1).map(part => parseInt(part!, 16) / 255) as [number, number, number]
  const max = Math.max(r, g, b)
  const delta = max - Math.min(r, g, b)
  if (delta < 0.08) return null
  const hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4
  return Math.round(((hue * 60) % 360) + 360) % 360
}
const distance = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b))

/**
 * A distinct hue for every calendar. Server colours are placed first and kept unless they are too close
 * to one already taken. The rest follow the golden angle, which spreads any number of calendars evenly;
 * when no well-spaced hue is left, a calendar gets the hue furthest from all the others.
 */
export function assignCalendarHues(calendars: CalendarSource[]) {
  const hues = new Map<number, number>()
  const taken: number[] = []
  const gap = Math.max(12, Math.min(30, 360 / (calendars.length + 1)))
  const nearest = (hue: number) => Math.min(360, ...taken.map(other => distance(other, hue)))
  const take = (id: number, hue: number) => {
    hues.set(id, hue)
    taken.push(hue)
  }
  for (const calendar of calendars) {
    const hue = hexHue(calendar.color)
    if (hue !== null && nearest(hue) >= gap) take(calendar.id, hue)
  }
  let step = 0
  /** The next golden-angle hue that keeps its distance, else the hue furthest from all others. */
  const next = () => {
    for (let tries = 0; tries < 64; tries++) {
      const candidate = Math.round(210 + step++ * 137.508) % 360
      if (nearest(candidate) >= gap) return candidate
    }
    let best = 0
    for (let candidate = 1; candidate < 360; candidate++) {
      if (nearest(candidate) > nearest(best)) best = candidate
    }
    return best
  }
  for (const calendar of calendars) if (!hues.has(calendar.id)) take(calendar.id, next())
  return hues
}

/**
 * Calendars or address books in sections per account, like Apple Calendar. A single account gets one
 * untitled section, so its list shows no heading.
 */
export function collectionSections<T extends Omit<CalendarSource, 'color'>>(items: T[]) {
  const sections = new Map<string, { label: string; items: T[] }>()
  for (const item of items) {
    const key = String(item.accountId ?? '')
    if (!sections.has(key)) sections.set(key, { label: item.accountLabel || 'Other', items: [] })
    sections.get(key)!.items.push(item)
  }
  const list = [...sections.values()]
  return list.length > 1 ? list : list.map(section => ({ ...section, label: '' }))
}
