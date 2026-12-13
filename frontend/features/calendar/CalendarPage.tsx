// The Calendar view, ported from the reference's CalendarView: calendars and a mini month on the
// left, the month (or day and week) grid in the middle, the day's agenda and the next two weeks on
// the right. Below 1180pt the calendars move into a popover; below 900pt the agenda goes under the
// grid; on a phone the header shrinks to one row and the grid to dates with dots. See frontend/NOTES.md.
import { useScrollMemory } from '../../state/scroll'
import { computed, keymap, Overlay, Scroll, signal, untracked, View, windowSize } from 'nsh'
import { Text } from '../../ui/text'
import { Popover } from 'nsh/base'
import { isoWeek, monthLabel, dayLabel, shortDay } from '../../data/calendar'
import type { CalendarMode } from '../../data/calendar'
import { Enter, popCard, slideFrom } from '../../ui/motion'
import { useWorkspace } from '../../state/workspace'
import { Button, Menu } from '../../ui/controls'
import { SideNavSection } from '../../ui/layout'
import { Icon, SegmentedControl } from '../../ui/primitives'
import { isDesktop, isPhone, layout, elevation, focusRing } from '../../ui/theme'
import { Agenda, PhoneAgenda } from './Agenda'
import { EventCard } from './EventCard'
import { EventDialog } from './EventDialog'
import { MiniMonth, WeekStrip } from './MiniMonth'
import { MonthGrid } from './MonthGrid'
import { calColor, calendarIcon } from './parts'
import { TimeGrid } from './TimeGrid'
import loader from '../../assets/icons/loader.svg'
import { lookClass } from '../../ui/look'
import { tip } from '../../ui/tooltip'
import { hintKeys } from '../../state/shortcuts'

const modeLabels: Record<CalendarMode, string> = { day: 'Day', days: '3 days', week: 'Week', month: 'Month' }

/** A calendar in the sidebar or the filter popover: its swatch shows whether it is shown. */
function CalendarToggle(props: { id: number; name: string; count?: number; check?: boolean }) {
  const { calendar } = useWorkspace()
  const off = () => calendar.hidden().includes(props.id)
  const color = () => calColor(calendar.hueOf(props.id))
  return <View role="button" focusable testID={'calendar-' + props.id} accessibilityLabel={props.name} accessibilityState={{ selected: !off() }}
    tooltip={tip(off() ? `Show ${props.name}` : `Hide ${props.name}`)} onPress={() => calendar.toggleCalendar(props.id)}
    class={lookClass(focusRing + ' flex-row items-center gap-2 px-2.5 rounded-control hover:bg-hover ')} style={{ minHeight: 34 }}>
    <View class="rounded-[4px]" style={{ width: 12, height: 12, backgroundColor: off() ? 'transparent' : color(), borderWidth: off() ? 1.5 : 0, borderColor: color() }} />
    <Text class={'flex-1 min-w-0 truncate text-small ' + (off() ? 'text-muted-foreground' : 'text-foreground')}>{props.name}</Text>
    {props.count !== undefined ? <Text class="text-meta text-muted-foreground tabular-nums">{String(props.count)}</Text> : null}
    {props.check && !off() ? <Icon src={calendarIcon.check} size={14} /> : null}
  </View>
}

function CalendarList(props: { counts?: boolean }) {
  const { calendar } = useWorkspace()
  return <View>
    {calendar.sections().map(section => <SideNavSection label={section.label || undefined}>
      {section.items.map(item => <CalendarToggle id={item.id} name={item.name} count={props.counts ? item.count : undefined} check={!props.counts} />)}
    </SideNavSection>)}
    {!calendar.calendars().length && !calendar.collections.loading() ? <Text class="px-2.5 py-1.5 mt-3.5 text-meta text-muted-foreground">No calendars yet</Text> : null}
  </View>
}

/** The left column from 1180pt: calendars by account with this month's counts, then the mini month. */
function Sidebar() {
  const { calendar } = useWorkspace()
  return <View testID="calendar-sidebar" class="shrink-0 pt-2 pb-1" style={{ width: layout.sidebarWidth }}>
    <View class="px-2.5 pt-1.5 pb-3.5 gap-0.5">
      <Text class="text-small font-semibold text-foreground-strong">Calendars</Text>
      <Text class="text-meta text-muted-foreground truncate">{monthLabel(calendar.month())}</Text>
    </View>
    <Scroll class="flex-1"><View class="pr-1 pt-2"><CalendarList counts /></View></Scroll>
    <MiniMonth />
  </View>
}

/** Below 1180pt the calendars to show are chosen in a popover from the toolbar. */
function CalendarFilter() {
  return <Popover placement="bottom" align="start" offset={6}
    popupClass={lookClass('bg-card rounded-card border border-border p-1.5 ' + elevation.floating())}
    trigger={<View role="button" focusable accessibilityLabel="Choose visible calendars" tooltip={tip('Choose visible calendars')}
      class={lookClass(focusRing + ' flex-row items-center gap-1.5 min-h-8 px-2 rounded-control hover:bg-hover')}>
      <Icon src={calendarIcon.calendarCheck} size={16} />
      {isPhone() ? null : <Text class="text-small font-medium text-foreground-strong">Calendars</Text>}
    </View>}>
    <View style={{ width: 240 }}><CalendarList /></View>
  </Popover>
}

/** Previous, Today and Next. */
function Stepper() {
  const { calendar } = useWorkspace()
  const unit = () => calendar.mode() === 'month' ? 'month' : calendar.mode() === 'week' ? 'week' : 'day'
  const atToday = () => calendar.month() === calendar.today().slice(0, 7) && calendar.selectedDay() === calendar.today()
  return <View class="flex-row items-center gap-0.5">
    {isPhone() ? null : <Button testID="calendar-previous" icon={calendarIcon.chevronLeft} variant="ghost" tone="neutral" size="sm" accessibilityLabel={`Previous ${unit()}`} keys={hintKeys('calendarPrevious')} press={() => calendar.shift(-1)} />}
    <Button testID="calendar-today" label="Today" variant="soft" size="xs" disabled={atToday()} press={calendar.goToday} />
    {isPhone() ? null : <Button testID="calendar-next" icon={calendarIcon.chevronRight} variant="ghost" tone="neutral" size="sm" accessibilityLabel={`Next ${unit()}`} keys={hintKeys('calendarNext')} press={() => calendar.shift(1)} />}
  </View>
}

function Header() {
  const { calendar } = useWorkspace()
  const heading = () => {
    const mode = calendar.mode()
    if (mode === 'month') return monthLabel(calendar.month())
    if (mode === 'day') return dayLabel(calendar.selectedDay())
    const days = calendar.spanned()
    return `${shortDay(days[0]!)} – ${shortDay(days.at(-1)!)} ${days.at(-1)!.slice(0, 4)}`
  }
  const modes = () => (isPhone() ? ['day', 'days', 'month'] : ['day', 'week', 'month']) as CalendarMode[]
  const status = () => calendar.events.loading() ? 'Loading…'
    : calendar.mode() === 'month' ? (calendar.monthTotal() === 1 ? '1 event this month' : `${calendar.monthTotal()} events this month`) : `Week ${isoWeek(calendar.selectedDay())}`
  // A phone has one row: the title opens the view and calendar choices.
  const titleMenu = () => [
    ...modes().map(mode => ({ id: 'mode:' + mode, label: modeLabels[mode], checked: calendar.mode() === mode })),
    ...calendar.calendars().map(item => ({ id: 'calendar:' + item.id, label: calendar.sections().length > 1 ? `${item.name} · ${item.accountLabel}` : item.name, checked: !calendar.hidden().includes(item.id) })),
  ]
  const chooseTitle = (id: string) => {
    const [kind, value] = id.split(':')
    if (kind === 'mode') calendar.mode.set(value as CalendarMode)
    else calendar.toggleCalendar(Number(value))
  }
  return <>{isPhone()
    ? <View class="gap-1 pl-1 pr-2 pt-1.5 pb-1 border-b border-border">
      <View class="flex-row items-center gap-1">
        <Menu label="Calendar view" items={titleMenu()} select={chooseTitle} testID="calendar-title-menu">
          <View class={lookClass("flex-row items-center gap-1 min-h-10 px-2 rounded-control hover:bg-hover")}>
            <Text testID="calendar-heading" class="text-title font-bold text-foreground-strong">{heading()}</Text>
            <Icon src={calendarIcon.chevronDown} size={16} />
          </View>
        </Menu>
        <View class="flex-1" />
        {calendar.canCreate() ? <Button testID="calendar-new" icon={calendarIcon.plus} variant="ghost" tone="neutral" accessibilityLabel="New event" press={() => calendar.create()} /> : null}
        <Stepper />
      </View>
      {calendar.events.error() ? <Text class="px-2 text-small text-c-red">Could not load events for this month.</Text> : null}
      {(calendar.events.data()?.warnings ?? []).map(warning => <Text class="px-2 text-small text-c-yellow">{warning}</Text>)}
    </View>
    : <View class="gap-2.5 px-4 pt-3.5 pb-3 border-b border-border">
      <View class="flex-row flex-wrap items-center gap-2">
        <Text testID="calendar-heading" class="flex-1 truncate text-title font-semibold tracking-[-0.015em] text-foreground-strong" style={{ minWidth: 150 }}>{heading()}</Text>
        <View class="flex-row items-center gap-0.5">
          {isDesktop() ? null : <CalendarFilter />}
          <View style={{ width: 168 }}>
            <SegmentedControl label="Calendar view" items={modes().map(value => ({ value, label: modeLabels[value] }))} value={calendar.mode()} change={value => calendar.mode.set(value)} />
          </View>
          {calendar.placeholder() ? <Icon src={loader} size={14} /> : null}
          {calendar.canCreate() ? <Button testID="calendar-new" icon={calendarIcon.plus} label="New event" size="sm" class="ml-1 mr-1.5" press={() => calendar.create()} /> : null}
          <Stepper />
        </View>
      </View>
      <View class="flex-row items-center gap-2 -mt-2">
        <Text testID="calendar-status" class="flex-1 text-meta text-muted-foreground">{status()}</Text>
        <Text class="text-meta text-muted-foreground">{calendar.mode() === 'month' ? 'Double-click a day to add an event' : 'Double-click a time to add an event'}</Text>
      </View>
      {calendar.events.error() ? <Text class="text-small text-c-red">Could not load events for this month.</Text> : null}
      {(calendar.events.data()?.warnings ?? []).map(warning => <Text class="text-small text-c-yellow">{warning}</Text>)}
    </View>}</>
}

/** The grid pane: header, then the month grid or the time grid. */
function MonthPane(props: { scrolls?: boolean }) {
  const { calendar } = useWorkspace()
  const timed = computed(() => calendar.mode() !== 'month')
  const period = computed(() => calendar.mode() + ':' + (timed() ? calendar.spanned()[0] : calendar.month()))
  const pendingFocus = signal<string | null>(null)
  const grid = () => {
    period()
    return untracked(() => <Enter motion={slideFrom(calendar.direction())} class="flex-1 min-h-0">
      {timed() ? <TimeGrid /> : <MonthGrid compact={isPhone()} pendingFocus={pendingFocus} />}
    </Enter>)
  }
  return <View testID="calendar-month" class={lookClass('bg-card overflow-hidden ' + (isPhone() ? '' : 'rounded-card border border-border ' + elevation.surface() + ' ') + (props.scrolls ? '' : 'flex-1 min-w-0 min-h-0'))}
    style={{ minHeight: props.scrolls && !isPhone() ? 480 : undefined, height: props.scrolls && timed() ? Math.min(680, windowSize().height * 0.8) : undefined }}>
    <Header />
    {timed() && isPhone() ? <WeekStrip /> : null}
    {/* Each period (and view) is a grid of its own: a new one slides in from the side the move came from. */}
    {grid()}
  </View>
}

/** The pressed event's card: beside the event on wider screens, a sheet at the bottom on a phone. */
function Peek() {
  const { calendar } = useWorkspace()
  const peek = () => calendar.peek()
  return <>{peek()
    ? isPhone()
      ? <Overlay onPressOutside={calendar.closePeek} onCancel={calendar.closePeek} class="absolute left-0 right-0 bottom-0 p-2">
        <Enter motion="slideInUp"><EventCard event={peek()!.event} /></Enter>
      </Overlay>
      : <Overlay anchor={peek()!.ref ?? null} placement="right" align="start" offset={10} margin={12} onPressOutside={calendar.closePeek} onCancel={calendar.closePeek}>
        <Enter motion={popCard}><EventCard event={peek()!.event} /></Enter>
      </Overlay>
    : null}</>
}

export function CalendarPage() {
  const { calendar } = useWorkspace()
  // Alt+Left and Alt+Right page the grid (the reference's calendar-previous and calendar-next).
  keymap.bind({ 'alt+left': () => calendar.shift(-1), 'alt+right': () => calendar.shift(1) }, { when: 'notEditing' })
  const layoutMode = computed(() => isPhone() ? 'phone' : windowSize().width <= 900 ? 'stacked' : 'split')
  const agendaWidth = computed(() => windowSize().width <= 1250 ? 300 : 340)
  const memory = useScrollMemory(useWorkspace().scroll, () => 'calendar-scroll')
  return <View testID="calendar-page" class="flex-1 flex-row min-w-0 min-h-0 gap-3">
    {isDesktop() ? <Sidebar /> : null}
    {layoutMode() === 'phone'
      ? <Scroll testID="calendar-scroll" class="flex-1 -m-2 bg-card" {...memory}><MonthPane scrolls /><View class="border-t border-border bg-background"><PhoneAgenda /></View></Scroll>
      : layoutMode() === 'stacked'
        ? <Scroll testID="calendar-scroll" class="flex-1" {...memory}><View class="gap-3"><MonthPane scrolls /><Agenda stacked /></View></Scroll>
        : <><MonthPane /><Agenda width={agendaWidth()} /></>}
    <Peek />
    {calendar.dialog() ? <EventDialog state={calendar.dialog()!} /> : null}
  </View>
}
