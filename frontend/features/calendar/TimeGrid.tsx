// The day, three-day and week grid, ported from the reference's CalendarTimeGrid: an hour ruler,
// all-day bars above, timed events packed side by side where they overlap, and a now line today.
import { Scroll, signal, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ViewRef } from 'nsh/types'
import { eventMoment, isoWeek, shortDay, weekdayOf } from '../../data/calendar'
import { allDayBars, clockLabel, clockMinutes, daySegments } from '../../data/calendarLayout'
import type { PlacedSegment, TimeBar } from '../../data/calendarLayout'
import { useWorkspace } from '../../state/workspace'
import { isPhone, focusRingInset } from '../../ui/theme'
import { calColor } from './parts'
import { useEventActions } from './eventActions'
import { useDayActions } from './dayActions'
import { compact, lookClass } from '../../ui/look'
import { tip } from '../../ui/tooltip'

/** An hour's height in points: shorter when Density is Compact, so more of the day shows. */
const hourHeight = () => compact() ? 36 : 48
const hours = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`)

function Segment(props: { segment: PlacedSegment }) {
  const { calendar } = useWorkspace()
  let ref: ViewRef | undefined
  const segment = () => props.segment
  const event = () => segment().event
  const hue = () => calendar.hueOf(event())
  const anchor = () => `tg-${event().id}-${segment().day}`
  const active = () => calendar.peek()?.anchor === anchor()
  const range = () => `${clockLabel(segment().start)} - ${clockLabel(segment().end)}`
  const height = () => Math.max(((segment().end - segment().start) / 60) * hourHeight() - 1, 20)
  const { Wrap, openSheet } = useEventActions(event, anchor, () => ref)
  return <View class="absolute" style={{
    top: (segment().start / 60) * hourHeight(), height: height(),
    left: `${(segment().col / segment().cols) * 100}%`, width: `${100 / segment().cols}%`,
  }}>
    <Wrap class="flex-1"><View ref={r => ref = r} role="button" focusable testID={anchor()} accessibilityLabel={`${event().summary || 'Untitled event'}, ${range()}`}
      onPress={e => e.clickCount === 2 ? calendar.expand(event()) : calendar.peekAt(event(), anchor(), ref)} onLongPress={isPhone() ? openSheet : undefined}
      class={lookClass(focusRingInset + ' flex-1 ml-px mr-0.5 overflow-hidden rounded-row pl-2 pr-1.5 py-0.5')}
      style={{
        backgroundColor: calColor(hue(), active() ? 0.34 : 0.18), borderLeftWidth: 3, borderLeftColor: calColor(hue()),
        borderWidth: active() ? 1 : 0, borderColor: calColor(hue()),
      }}
      hoverStyle={{ backgroundColor: calColor(hue(), 0.28) }}>
      <Text class="truncate text-label font-semibold text-foreground-strong">{event().summary || 'Untitled event'}</Text>
      <Text class="truncate text-tiny text-muted-foreground tabular-nums">{range()}</Text>
      {event().location ? <Text class="truncate text-tiny text-muted-foreground">{event().location}</Text> : null}
    </View></Wrap>
  </View>
}

function AllDayBar(props: { bar: TimeBar; columns: number }) {
  const { calendar } = useWorkspace()
  let ref: ViewRef | undefined
  const bar = () => props.bar
  const event = () => bar().event
  const hue = () => calendar.hueOf(event())
  const anchor = () => `tg-bar-${event().id}`
  const active = () => calendar.peek()?.anchor === anchor()
  const { Wrap, openSheet } = useEventActions(event, anchor, () => ref)
  return <View class="absolute" style={{ top: 4 + bar().lane * 24, height: 22, left: `${(bar().from / props.columns) * 100}%`, width: `${(bar().span / props.columns) * 100}%` }}>
    <Wrap class="flex-1"><View ref={r => ref = r} role="button" focusable testID={anchor()} accessibilityLabel={`${event().summary || 'Untitled event'}, All day`}
      onPress={e => e.clickCount === 2 ? calendar.expand(event()) : calendar.peekAt(event(), anchor(), ref)} onLongPress={isPhone() ? openSheet : undefined}
      class={focusRingInset + ' ' + ('flex-1 flex-row items-center pl-2 pr-1.5 ' + (bar().clipStart ? 'rounded-r-[5px] ' : 'ml-0.5 rounded-[5px] ') + (bar().clipEnd ? 'rounded-r-none' : 'mr-0.5'))}
      style={{ backgroundColor: calColor(hue(), active() ? 0.32 : 0.2), borderLeftWidth: 3, borderLeftColor: calColor(hue()), borderWidth: active() ? 1 : 0, borderColor: calColor(hue()) }}
      hoverStyle={{ backgroundColor: calColor(hue(), 0.28) }}>
      <Text class="flex-1 truncate text-label text-foreground-strong">{event().summary || 'Untitled event'}</Text>
    </View></Wrap>
  </View>
}

/** The half-hour slot at `y` points down a day's column. */
const slotTime = (y: number) => clockLabel(Math.min(Math.max(Math.floor((y / hourHeight()) * 2) * 30, 0), 1410))

/** A day's column: a double click or a long press starts an event at that time; a right click offers the day's menu. */
function DayColumn(props: { day: string; class: string; children?: any }) {
  const { calendar } = useWorkspace()
  // The slot under the pointer, for the menu's "New event at …".
  const slot = signal<string | undefined>(undefined)
  const { Wrap } = useDayActions(() => props.day, slot)
  return <Wrap class={props.class}><View testID={'column-' + props.day} focusable={false} class="flex-1 relative"
    onMouseMove={e => slot.set(slotTime(e.position.y))}
    onPress={e => e.clickCount === 2 && calendar.create(props.day, false, slotTime(e.position.y))}
    onLongPress={e => calendar.create(props.day, false, slotTime(e.position.y))}>
    {props.children}
  </View></Wrap>
}

export function TimeGrid() {
  const { calendar, now } = useWorkspace()
  const days = () => calendar.spanned()
  const gutter = () => isPhone() ? 36 : 48
  const bars = () => allDayBars(calendar.visible(), days())
  const lanes = () => bars().reduce((max, bar) => Math.max(max, bar.lane + 1), 0)
  const weekend = (day: string) => [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay())
  const nowMinutes = () => clockMinutes(eventMoment(new Date(now()).toISOString()).clock)
  // Opens at 07:30, or an hour before now when today is shown early in the day.
  const start = days().includes(calendar.today()) && nowMinutes() < 420 ? nowMinutes() - 60 : 450
  const columnTint = (day: string) => day === calendar.today() ? 'bg-selected/55' : weekend(day) ? 'bg-muted/45' : ''
  return <View testID="time-grid" class="flex-1 min-h-0">
    <View class="flex-row border-b border-border">
      <View style={{ width: gutter() }} class="items-center justify-center py-2">
        <Text class="text-tiny font-semibold text-muted-foreground">{days().length > 1 ? `W${isoWeek(days()[0]!)}` : ''}</Text>
      </View>
      {days().map(day => <View class="flex-1 min-w-0 flex-row items-center justify-center gap-1.5 py-1.5 px-0.5 border-l border-border">
        {isPhone() && days().length > 3 ? null : <Text class="text-label font-medium uppercase text-muted-foreground">{weekdayOf(day).slice(0, 3)}</Text>}
        <View class={lookClass('items-center justify-center rounded-full px-1.5 ' + (day === calendar.today() ? 'bg-accent-fill shadow-sm' : ''))} style={{ minWidth: 26, height: 26 }} tooltip={tip(shortDay(day))}>
          <Text class={'text-small font-semibold tabular-nums ' + (day === calendar.today() ? 'text-primary-foreground' : 'text-foreground-strong')}>{String(Number(day.slice(8, 10)))}</Text>
        </View>
      </View>)}
    </View>
    {lanes() ? <View class="flex-row border-b border-border">
      <View style={{ width: gutter() }} class="items-center py-2"><Text class="text-tiny font-semibold text-muted-foreground">all-day</Text></View>
      <View class="flex-1 relative" style={{ height: Math.min(lanes() * 24 + 8, 96) }}>
        <View class="absolute inset-0 flex-row">
          {days().map(day => <View focusable={false} onPress={e => e.clickCount === 2 && calendar.create(day, true)} class={'flex-1 border-l border-border ' + columnTint(day)} />)}
        </View>
        {bars().map(bar => <AllDayBar bar={bar} columns={days().length} />)}
      </View>
    </View> : null}
    <Scroll testID="time-grid-body" class="flex-1" contentOffset={{ y: (Math.min(Math.max(start, 0), 1200) / 60) * hourHeight() }}>
      <View class="flex-row" style={{ height: hourHeight() * 24 }}>
        <View style={{ width: gutter() }} class="relative">
          {hours.map((hour, index) => index ? <Text class="absolute right-1.5 text-tiny text-muted-foreground tabular-nums" style={{ top: index * hourHeight() - 7 }}>{hour}</Text> : null)}
        </View>
        <View class="flex-1 flex-row min-w-0">
          {days().map(day => <DayColumn day={day} class={'flex-1 min-w-0 relative border-l border-border ' + columnTint(day)}>
            {hours.map((_, index) => <>
              <View class="absolute left-0 right-0 h-px bg-border" style={{ top: index * hourHeight(), pointerEvents: 'none' }} />
              <View class="absolute left-0 right-0 h-px bg-border/40" style={{ top: index * hourHeight() + hourHeight() / 2, pointerEvents: 'none' }} />
            </>)}
            {daySegments(calendar.visible(), day, days()).map(segment => <Segment segment={segment} />)}
            {day === calendar.today() ? <View class="absolute left-0 right-0" style={{ top: (nowMinutes() / 60) * hourHeight() - 1, height: 2, pointerEvents: 'none' }}>
              <View class="absolute left-0 right-0 bg-primary" style={{ top: 0, height: 2 }} />
              <View class="absolute rounded-full bg-primary" style={{ top: -3, left: -4, width: 8, height: 8 }} />
            </View> : null}
          </DayColumn>)}
        </View>
      </View>
    </Scroll>
  </View>
}
