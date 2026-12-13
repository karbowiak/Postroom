// The right column, ported from the reference's CalendarAgenda: the selected day's agenda above
// the next two weeks. On a phone both read as one list under quiet day headings.
import { useScrollMemory } from '../../state/scroll'
import { Scroll, View } from 'nsh'
import { Text } from '../../ui/text'
import { dayLabel, daysUntil, shortDay, weekdayOf } from '../../data/calendar'
import type { PlacedCalendarEvent } from '../../data/calendar'
import { Enter, riseIn } from '../../ui/motion'
import { useWorkspace } from '../../state/workspace'
import { Icon } from '../../ui/primitives'
import { tokenColor, elevation } from '../../ui/theme'
import { AgendaRow, calendarIcon } from './parts'
import { lookClass } from '../../ui/look'

function Empty(props: { icon: any; title: string }) {
  return <View class="flex-row items-center gap-3 px-4 pt-2 pb-3">
    <View class="items-center justify-center rounded-full bg-primary/12" style={{ width: 36, height: 36 }}><Icon src={props.icon} size={16} color={tokenColor('primary')} /></View>
    <Text class="text-body font-medium text-foreground">{props.title}</Text>
  </View>
}

function DayItems(props: { items: PlacedCalendarEvent[]; prefix: string; upcoming?: boolean; card?: boolean }) {
  return <View class={props.card ? 'gap-1.5' : 'gap-0.5'}>
    {props.items.map(item => <AgendaRow item={item} anchor={`${props.prefix}-${item.event.id}`} upcoming={props.upcoming} card={props.card} />)}
  </View>
}

function UpcomingHeading(props: { day: string }) {
  const { calendar } = useWorkspace()
  const relative = () => daysUntil(props.day, calendar.today())
  return <View class="flex-row items-baseline gap-1.5 px-4 pt-3 pb-1">
    <Text class="uppercase tracking-[0.05em] text-meta font-semibold text-muted-foreground">{weekdayOf(props.day).slice(0, 3)}</Text>
    <Text class="uppercase tracking-[0.05em] text-muted-foreground font-semibold text-meta">{shortDay(props.day)}</Text>
    {relative() ? <Text class="font-medium text-muted-foreground text-meta">{'· ' + relative()}</Text> : null}
  </View>
}

/**
 * The right column (from 900pt) or the block under the grid: the selected day, then the next two
 * weeks, as one agenda in a single pane, the reference's adaptive-shell `.cal-side-stack`.
 */
export function Agenda(props: { width?: number; stacked?: boolean }) {
  const memory = useScrollMemory(useWorkspace().scroll, () => 'agenda')
  return <View testID="calendar-agenda" class={lookClass('bg-card rounded-card border border-border overflow-hidden ' + elevation.surface() + ' ' + (props.stacked ? '' : 'min-h-0'))}
    style={{ width: props.width, minHeight: props.stacked ? 280 : undefined }}>
    {props.stacked ? <AgendaList /> : <Scroll class="flex-1" {...memory}><AgendaList /></Scroll>}
  </View>
}

/** The selected day, then the next two weeks, as event cards under quiet uppercase day headings. */
function AgendaList(props: { bottomSpace?: boolean }) {
  const { calendar } = useWorkspace()
  const day = () => calendar.selectedDay()
  return <View testID="day-agenda" class={props.bottomSpace ? 'pb-24' : 'pb-3'}>
    <View class="flex-row items-center gap-1.5 px-4 pt-3 pb-1">
      {/* "Today · Monday 7 December"; another day names its weekday once. */}
      {day() === calendar.today() ? <Text class="text-meta font-semibold uppercase tracking-[0.04em] text-muted-foreground">Today ·</Text> : null}
      <Text class="flex-1 text-meta font-semibold uppercase tracking-[0.04em] text-muted-foreground truncate">{dayLabel(day())}</Text>
    </View>
    {calendar.selectedEvents().length
      ? <Enter motion={riseIn} class="px-2"><DayItems items={calendar.selectedEvents()} prefix="agenda" card /></Enter>
      : <Empty icon={calendarIcon.coffee} title={calendar.events.loading() ? 'Loading…' : 'Nothing scheduled'} />}
    {calendar.comingUp().map(([upcomingDay, items]) => <View>
      <UpcomingHeading day={upcomingDay} />
      <View class="px-2"><DayItems items={items} prefix="upcoming" upcoming card /></View>
    </View>)}
    {!calendar.comingUp().length ? <Empty icon={calendarIcon.sun} title={calendar.upcoming.loading() ? 'Loading…' : 'A quiet two weeks'} /> : null}
  </View>
}

/** A phone's agenda: the same list, in the page's scroll, with room for the floating button. */
export function PhoneAgenda() {
  return <View testID="calendar-agenda"><AgendaList bottomSpace /></View>
}
