// Calendar layout, ported from the Nuxt reference (app/utils/calendar-layout.ts): month grid bars
// for multi-day events, and the time grid's segments, columns and all-day bars.
import { eventDays, eventMoment } from './calendar'
import type { CalendarEvent } from './calendar'
import { pad2 } from './time'

// ── Month grid bars ────────────────────────────────────────────────────

export type MonthBar = { event: CalendarEvent; week: number; column: number; span: number; lane: number; startsBefore: boolean; endsAfter: boolean }

/** Multi-day events become bars spanning their days within each week, stacked in lanes. */
export function monthBars(grid: string[], events: CalendarEvent[]) {
  const multiDay = events.filter(event => eventDays(event).length > 1)
  const bars: MonthBar[] = []
  for (let week = 0; week < grid.length / 7; week++) {
    const days = grid.slice(week * 7, week * 7 + 7)
    const laneEnds: number[] = []
    multiDay
      .map(event => {
        const covered = eventDays(event)
        const first = days.findIndex(day => covered.includes(day))
        const last = days.findLastIndex(day => covered.includes(day))
        return { event, covered, first, last }
      })
      .filter(item => item.first >= 0)
      .sort((a, b) => a.first - b.first || b.last - b.first - (a.last - a.first))
      .forEach(({ event, covered, first, last }) => {
        let lane = laneEnds.findIndex(end => end < first)
        if (lane < 0) lane = laneEnds.length
        laneEnds[lane] = last
        bars.push({
          event, week, column: first, span: last - first + 1, lane,
          startsBefore: covered[0]! < days[first]!, endsAfter: covered.at(-1)! > days[last]!,
        })
      })
  }
  return bars
}

// ── Time grid layout ────────────────────────────────────────────────────

export const dayMinutes = 1440
export type Segment = { event: CalendarEvent; day: string; start: number; end: number }
export type PlacedSegment = Segment & { col: number; cols: number }
export type TimeBar = { event: CalendarEvent; from: number; span: number; lane: number; clipStart: boolean; clipEnd: boolean }

export function clockMinutes(clock: string) {
  return Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5))
}
export function clockLabel(minutes: number) {
  const m = Math.min(minutes, dayMinutes)
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`
}

/** All-day events and timed events lasting a day or longer render as bars in the all-day row. */
export function isBarEvent(event: CalendarEvent) {
  if (event.allDay) return true
  return Date.parse(event.end) - Date.parse(event.start) >= 86_400_000
}

/** Splits a timed event into one segment per visible day it touches (minutes since midnight). */
export function eventSegments(event: CalendarEvent, days: string[]): Segment[] {
  const start = eventMoment(event.start)
  const end = eventMoment(event.end)
  const startMin = clockMinutes(start.clock)
  const endMin = clockMinutes(end.clock)
  const segments: Segment[] = []
  for (const day of days) {
    if (day < start.day || day > end.day) continue
    const from = day === start.day ? startMin : 0
    const to = day === end.day ? endMin : dayMinutes
    if (day === end.day && day !== start.day && to === 0) continue
    segments.push({ event, day, start: from, end: Math.max(to, from + 1) })
  }
  return segments
}

/** Interval-graph column packing: overlapping segments share a cluster and split its width. */
export function packSegments(segments: Segment[], minLength = 0): PlacedSegment[] {
  const sorted = [...segments].sort((a, b) => a.start - b.start || b.end - a.end)
  const placed: PlacedSegment[] = []
  let cluster: PlacedSegment[] = []
  let ends: number[] = []
  let clusterEnd = 0
  const flush = () => {
    for (const item of cluster) item.cols = ends.length
    placed.push(...cluster)
    cluster = []
    ends = []
  }
  for (const segment of sorted) {
    if (cluster.length && segment.start >= clusterEnd) flush()
    let col = ends.findIndex(end => end <= segment.start)
    if (col < 0) col = ends.length
    const visualEnd = Math.max(segment.end, segment.start + minLength)
    ends[col] = visualEnd
    clusterEnd = Math.max(clusterEnd, visualEnd)
    cluster.push({ ...segment, col, cols: 1 })
  }
  flush()
  return placed
}

export function daySegments(events: CalendarEvent[], day: string, days: string[]) {
  const all = events.filter(e => !isBarEvent(e)).flatMap(e => eventSegments(e, days))
  return packSegments(all.filter(s => s.day === day), 20)
}

/** Horizontal all-day bars clipped to the visible range and stacked into lanes. */
export function allDayBars(events: CalendarEvent[], days: string[]): TimeBar[] {
  const bars: Omit<TimeBar, 'lane'>[] = []
  for (const event of events.filter(isBarEvent)) {
    const touched = eventDays(event)
    const indexes = days.map((d, i) => (touched.includes(d) ? i : -1)).filter(i => i >= 0)
    if (!indexes.length) continue
    const from = indexes[0]!
    bars.push({
      event, from, span: indexes[indexes.length - 1]! - from + 1,
      clipStart: touched[0]! < days[from]!,
      clipEnd: touched[touched.length - 1]! > days[from + indexes.length - 1]!,
    })
  }
  bars.sort((a, b) => a.from - b.from || b.span - a.span)
  const laneEnds: number[] = []
  return bars.map(bar => {
    let lane = laneEnds.findIndex(end => end <= bar.from)
    if (lane < 0) lane = laneEnds.length
    laneEnds[lane] = bar.from + bar.span
    return { ...bar, lane }
  })
}
