// The month grid, ported from the reference's CalendarMonthGrid: six weeks with week numbers,
// today's date in the accent, time-coded chips, and multi-day events as bars across their days.
// On a phone the cells shrink to a date and up to four colored dots.
import { cleanup, computed, keymap, View } from 'nsh'
import { Text } from '../../ui/text'
import type { Signal } from 'nsh'
import type { ViewRef } from 'nsh/types'
import { addDays, dayLabel, eventMoment, eventTimeRange, isoWeek, monthLabel, weekdayOf } from '../../data/calendar'
import { monthBars } from '../../data/calendarLayout'
import type { CalendarEvent, PlacedCalendarEvent } from '../../data/calendar'
import type { MonthBar } from '../../data/calendarLayout'
import { useWorkspace } from '../../state/workspace'
import { calColor } from './parts'
import { useEventActions } from './eventActions'
import { useDayActions } from './dayActions'
import { isPhone, focusRing, tokenColor } from '../../ui/theme'
import { tip } from '../../ui/tooltip'

const weekNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
/** Head (26) plus the cell's top padding (6). */
const barTop = 32
const laneHeight = 21

function Chip(props: { item: PlacedCalendarEvent; anchor: string; outside?: boolean }) {
  const { calendar } = useWorkspace()
  let ref: ViewRef | undefined
  const event = () => props.item.event
  const hue = () => calendar.hueOf(event())
  const active = () => calendar.peek()?.anchor === props.anchor || calendar.dialog()?.event?.id === event().id
  const allDay = () => !props.item.clock
  const { Wrap, openSheet } = useEventActions(event, () => props.anchor, () => ref)
  return <Wrap><View ref={r => ref = r} role="button" focusable testID={props.anchor} onLongPress={isPhone() ? openSheet : undefined}
    accessibilityLabel={`${event().summary || 'Untitled event'}, ${eventTimeRange(event())}`} tooltip={tip(`${event().summary || 'Untitled event'} · ${eventTimeRange(event())}`)}
    onPress={e => e.clickCount === 2 ? calendar.expand(event()) : calendar.peekAt(event(), props.anchor, ref)}
    class={focusRing + ' ' + ('flex-row items-center gap-1 min-w-0 rounded-[5px] pr-1.5 pl-2 py-0.5 ' + (props.outside ? 'opacity-55' : ''))}
    style={{
      borderLeftWidth: 3, borderLeftColor: calColor(hue()),
      backgroundColor: active() ? calColor(hue(), 0.32) : allDay() ? calColor(hue(), 0.2) : 'transparent',
      // The active chip carries a thin ring in its calendar's color, as the reference's inset ring.
      ...(active() ? { borderTopWidth: 1, borderRightWidth: 1, borderBottomWidth: 1, borderColor: calColor(hue(), 0.7), borderLeftColor: calColor(hue()) } : {}),
    }}
    hoverStyle={{ backgroundColor: calColor(hue(), active() ? 0.32 : 0.16) }}>
    <Text class="flex-1 min-w-0 truncate text-label font-medium text-foreground-strong">{event().summary || 'Untitled event'}</Text>
    {props.item.clock ? <Text class="shrink-0 text-tiny text-muted-foreground tabular-nums">{props.item.clock}</Text> : null}
  </View></Wrap>
}

function Bar(props: { bar: MonthBar }) {
  const { calendar } = useWorkspace()
  let ref: ViewRef | undefined
  const bar = () => props.bar
  const event = (): CalendarEvent => bar().event
  const hue = () => calendar.hueOf(event())
  const anchor = () => `bar-${event().id}-${bar().week}`
  const active = () => calendar.peek()?.anchor === anchor()
  const { Wrap, openSheet } = useEventActions(event, anchor, () => ref)
  return <View class="absolute" style={{
    top: barTop + bar().lane * laneHeight, left: `${(bar().column / 7) * 100}%`, width: `${(bar().span / 7) * 100}%`,
  }}>
    <Wrap><View ref={r => ref = r} role="button" focusable testID={anchor()} accessibilityLabel={`${event().summary || 'Untitled event'}, ${eventTimeRange(event())}`}
      onLongPress={isPhone() ? openSheet : undefined} tooltip={tip(`${event().summary || 'Untitled event'} · ${eventTimeRange(event())}`)}
      onPress={e => e.clickCount === 2 ? calendar.expand(event()) : calendar.peekAt(event(), anchor(), ref)}
      class={focusRing + ' ' + ('flex-row items-center gap-1.5 h-[19px] px-2 overflow-hidden '
        + (bar().startsBefore ? 'rounded-r-[5px] ' : 'ml-1 rounded-[5px] ') + (bar().endsAfter ? 'rounded-r-none ' : 'mr-1 '))}
      style={{
        backgroundColor: calColor(hue(), active() ? 0.34 : 0.24),
        borderLeftWidth: bar().startsBefore ? 0 : 3, borderLeftColor: calColor(hue()),
        borderWidth: active() ? 1 : 0, borderColor: calColor(hue()),
      }}
      hoverStyle={{ backgroundColor: calColor(hue(), 0.34) }}>
      <Text class="flex-1 min-w-0 truncate text-label font-semibold text-foreground-strong">{event().summary || 'Untitled event'}</Text>
      {!event().allDay && !bar().startsBefore ? <Text class="text-tiny text-muted-foreground tabular-nums">{eventMoment(event().start).clock}</Text> : null}
    </View></Wrap>
  </View>
}

/** How far an arrow key moves the selected day: a day sideways, a week up or down. */
const arrowSteps: Record<string, number> = { left: -1, right: 1, up: -7, down: 7 }

function DayCell(props: { day: string; index: number; lanes: number; compact: boolean; multiDay: Set<string>; dayRef: (day: string, ref: ViewRef) => void; keys: (day: string) => () => void }) {
  /** The arrows' bindings while this day's date has the keyboard focus. */
  let releaseKeys: (() => void) | undefined
  cleanup(() => releaseKeys?.())
  const { calendar } = useWorkspace()
  const day = () => props.day
  const outside = () => !day().startsWith(calendar.month())
  const today = () => day() === calendar.today()
  const selected = () => day() === calendar.selectedDay()
  const weekend = () => ['Saturday', 'Sunday'].includes(weekdayOf(day()))
  const past = () => day() < calendar.today()
  const placed = () => calendar.byDay().get(day()) ?? []
  /** Single-day events as chips; multi-day ones are drawn as bars. */
  const chips = () => placed().filter(item => !props.multiDay.has(item.event.id))
  const limit = () => Math.max(1, 3 - props.lanes)
  const press = (count: number) => count === 2 ? calendar.create(day()) : calendar.selectDay(day())
  const lastColumn = () => props.index % 7 === 6
  const lastRow = () => props.index >= 35
  const { Wrap } = useDayActions(day)
  // The cell takes the pointer (a click selects, a double click creates); its date is the keyboard's stop.
  return <Wrap class="flex-1 min-w-0"><View testID={'day-' + day()} role="cell" focusable={false} onPress={e => press(e.clickCount)} onLongPress={() => calendar.create(day())}
    class={('flex-1 min-w-0 overflow-hidden ' + (props.compact ? 'items-center gap-1 px-0.5 py-1 ' : 'gap-1 pt-1.5 px-1.5 pb-2 ')
      + (lastColumn() ? '' : 'border-r ') + (lastRow() ? '' : 'border-b ') + 'border-border '
      + (selected() ? 'bg-selected' : outside() ? 'bg-background-muted/60 hover:bg-hover' : weekend() ? 'bg-muted/45 hover:bg-hover' : 'hover:bg-hover'))}>
    {selected() ? <View class="absolute inset-0 border border-selected-ring" style={{ pointerEvents: 'none' }} /> : null}
    <View class={'flex-row items-center ' + (props.compact ? 'justify-center' : '')} style={{ minHeight: 26 }}>
      {props.index % 7 === 0 && !props.compact
        ? <Text class="text-tiny font-semibold text-muted-foreground opacity-70 tabular-nums" tooltip={tip('Week ' + isoWeek(day()))}>{String(isoWeek(day()))}</Text>
        : null}
      {props.compact ? null : <View class="flex-1" />}
      <View ref={ref => props.dayRef(day(), ref)} role="button" focusable={selected()} testID={'day-number-' + day()} accessibilityLabel={`${dayLabel(day())}, ${placed().length === 1 ? '1 event' : `${placed().length} events`}`}
        accessibilityState={{ selected: selected(), current: today() ? 'date' : undefined }} onPress={e => press(e.clickCount)}
        onFocus={() => { releaseKeys?.(); releaseKeys = props.keys(day()) }} onBlur={() => { releaseKeys?.(); releaseKeys = undefined }}
        class={focusRing + ' ' + ('items-center justify-center rounded-full px-1.5 ' + (today() ? 'bg-linear-to-b from-accent-fill to-primary' : 'hover:bg-muted'))}
        style={{ minWidth: 26, height: 26, boxShadow: today() ? `0 2px 10px -2px ${tokenColor('primary')}` : undefined }}>
        <Text class={'text-meta tabular-nums ' + (today() ? 'font-semibold text-primary-foreground'
          : outside() || past() ? 'font-medium text-muted-foreground' : 'font-semibold text-foreground-strong')}>{String(Number(day().slice(8, 10)))}</Text>
      </View>
    </View>
    {props.compact
      ? <View class="flex-row gap-1">{placed().slice(0, 4).map(item => <View class="rounded-full" style={{ width: 5, height: 5, backgroundColor: calColor(calendar.hueOf(item.event)) }} />)}</View>
      : <>
        {props.lanes ? <View class="shrink-0" style={{ height: props.lanes * laneHeight }} /> : null}
        {chips().slice(0, limit()).map(item => <Chip item={item} anchor={`chip-${item.event.id}-${day()}`} outside={outside()} />)}
        {chips().length > limit()
          ? <View role="button" focusable accessibilityLabel={`${chips().length - limit()} more on ${dayLabel(day())}`} onPress={() => calendar.selectDay(day())} class={focusRing + ' self-start rounded-[4px] px-1.5 py-px hover:bg-active'}>
            <Text class="text-tiny font-semibold text-primary">{`+${chips().length - limit()} more`}</Text>
          </View>
          : null}
      </>}
  </View></Wrap>
}

export function MonthGrid(props: { compact?: boolean; pendingFocus?: Signal<string | null> }) {
  const { calendar } = useWorkspace()
  const weeks = computed(() => Array.from({ length: 6 }, (_, week) => calendar.grid().slice(week * 7, week * 7 + 7)))
  const bars = computed(() => monthBars(calendar.grid(), calendar.visible()))
  const multiDay = computed(() => new Set(bars().map(bar => bar.event.id)))
  const lanes = (week: number) => bars().filter(bar => bar.week === week).reduce((most, bar) => Math.max(most, bar.lane + 1), 0)
  // The selected day's date is the grid's one Tab stop; the arrows move the selection, and the focus with it.
  const dayRefs = new Map<string, ViewRef>()
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => clearTimeout(focusTimer))
  const move = (day: string, step: number) => {
    const next = addDays(day, step)
    props.pendingFocus?.set(next)
    calendar.selectDay(next)
    // Past the month's grid the next month's grid is drawn first.
    clearTimeout(focusTimer)
    focusTimer = setTimeout(() => {
      const ref = dayRefs.get(next)
      if (ref) { props.pendingFocus?.set(null); ref.focus() }
    }, 0)
  }
  const registerDay = (day: string, ref: ViewRef) => {
    dayRefs.set(day, ref)
    if (props.pendingFocus?.() === day) {
      props.pendingFocus.set(null)
      clearTimeout(focusTimer)
      focusTimer = setTimeout(() => ref.focus(), 0)
    }
  }
  // Bound while a date has the focus (WAI-ARIA's grid keys), so the arrows stay the page's elsewhere.
  const keys = (day: string) => keymap.bind(Object.fromEntries(Object.entries(arrowSteps).map(([key, step]) => [key, () => move(day, step)])),
    { when: 'notEditing', overFocused: true })
  return <View testID="month-grid" role="grid" accessibilityLabel={monthLabel(calendar.month())} class={props.compact ? '' : 'flex-1 min-h-0'}>
    <View role="row" class="flex-row border-b border-border">
      {weekNames.map(name => <View role="columnheader" accessibilityLabel={name} class={'flex-1 ' + (props.compact ? 'py-1.5 items-center' : 'px-2.5 py-2')}>
        <Text class="text-tiny font-semibold uppercase tracking-[0.08em] text-muted-foreground">{props.compact ? name.slice(0, 1) : name}</Text>
      </View>)}
    </View>
    <View class={(props.compact ? '' : 'flex-1 min-h-0 ') + (calendar.placeholder() ? 'opacity-60' : '')}>
      {weeks().map((days, week) => <View role="row" class={'flex-row ' + (props.compact ? '' : 'flex-1')} style={{ minHeight: props.compact ? 54 : 96, height: props.compact ? 54 : undefined }}>
        {days.map((day, column) => <DayCell day={day} index={week * 7 + column} lanes={props.compact ? 0 : lanes(week)} compact={!!props.compact} multiDay={multiDay()}
          dayRef={registerDay} keys={keys} />)}
        {props.compact ? null : bars().filter(bar => bar.week === week).map(bar => <Bar bar={bar} />)}
      </View>)}
    </View>
  </View>
}
