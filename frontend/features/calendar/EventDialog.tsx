// Create, edit and delete an event: the reference's CalendarEventDialog. The form on the left
// (title, when, place, calendar, notes) and the details on the right; on a narrow window the
// details follow the form.
import { computed, effect, Scroll, signal, untracked, View, windowSize } from 'nsh'
import { Text } from '../../ui/text'
import { DatePicker, Input, TimeField } from 'nsh/base'
import { addDays, alertLabel, dayLabel, DISPLAY_ZONE, eventDuration, eventMoment, zonedToIso } from '../../data/calendar'
import type { EventAlert } from '../../data/calendar'
import { AlertsEditor } from './AlertsEditor'
import { useWorkspace } from '../../state/workspace'
import type { EventDialogState, EventDraft } from '../../state/calendar'
import { Button, Select, Switch, TextField } from '../../ui/controls'
import { Modal } from '../../ui/Modal'
import { Icon } from '../../ui/primitives'
import { focusRing, isPhone } from '../../ui/theme'
import { calendarIcon, CalDot } from './parts'
import { DeleteConfirm } from './EventCard'
import { PlaceMap } from '../../ui/PlaceMap'
import { lookClass } from '../../ui/look'

const plusHour = (clock: string) => {
  const [hours, minutes] = clock.split(':').map(Number) as [number, number]
  return `${String(Math.min(hours + 1, 23)).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

function DateField(props: { label: string; value: string; change: (day: string) => void; disabled?: boolean; testID?: string }) {
  return <DatePicker testID={props.testID} accessibilityLabel={props.label} value={props.value} disabled={props.disabled} firstDayOfWeek={1}
    onChange={event => { if (typeof event.value === 'string') props.change(event.value.slice(0, 10)) }}
    popupClass={lookClass("bg-card rounded-card border border-border shadow-xl p-3")}
    headerClass="flex-row items-center justify-between pb-2" itemClass={lookClass("w-8 h-8 items-center justify-center rounded-full text-small text-foreground-strong hover:bg-hover selected:bg-primary selected:text-primary-foreground data-outside:text-muted-foreground data-today:font-bold")}
    trigger={<View class={lookClass(focusRing + ' flex-row items-center gap-2 min-h-9 px-2.5 rounded-control border border-border bg-muted ' + (props.disabled ? 'opacity-60' : 'hover:bg-hover'))}>
      <Text class="text-small text-foreground-strong tabular-nums">{props.value}</Text>
      <Icon src={calendarIcon.calendar} size={14} />
    </View>} />
}

function ClockField(props: { label: string; value: string; change: (clock: string) => void; disabled?: boolean; testID?: string }) {
  return <TimeField testID={props.testID} accessibilityLabel={props.label} value={props.value} disabled={props.disabled}
    onChange={event => props.change(event.value.slice(0, 5))}
    class={lookClass('flex-row items-center h-9 px-2.5 rounded-control border border-border bg-muted ' + (props.disabled ? 'opacity-60' : ''))}
    segmentClass={lookClass("text-small text-foreground-strong tabular-nums px-px rounded-[3px] focus:bg-primary focus:text-primary-foreground")}
    separatorClass={lookClass("text-small text-muted-foreground")} />
}

function Row(props: { icon: any; children?: any; top?: boolean }) {
  return <View class={'flex-row gap-3.5 py-2.5 ' + (props.top ? 'items-start' : 'items-center')}>
    <View style={{ width: 18, marginTop: props.top ? 8 : 0 }}><Icon src={props.icon} size={18} /></View>
    <View class="flex-1 min-w-0">{props.children}</View>
  </View>
}

export function EventDialog(props: { state: EventDialogState }) {
  const { calendar } = useWorkspace()
  const event = props.state.event
  const isNew = !event
  const start = event ? eventMoment(event.start) : null
  const end = event ? eventMoment(event.end) : null
  /** The calendar chosen in the form; until then the event's own, or the preferred one once the calendars load. */
  const chosenCalendar = signal<number | null>(null)
  const calendarId = () => chosenCalendar() ?? event?.calendarId ?? calendar.preferredCalendar()?.id ?? 0
  const summary = signal(event?.summary ?? '')
  const location = signal(event?.location ?? '')
  const description = signal(event?.description ?? '')
  const allDay = signal(event ? event.allDay : props.state.allDay)
  const startDay = signal(start?.day ?? props.state.day)
  const startTime = signal(start?.clock || props.state.time || '09:00')
  // All-day ends are exclusive on the wire but inclusive in the form.
  const endDay = signal(event ? (event.allDay ? addDays(end!.day, -1) : end!.day) : props.state.day)
  const endTime = signal(end?.clock || plusHour(props.state.time || '09:00'))
  const busy = () => calendar.saving() || calendar.removing()

  const current = computed(() => (calendar.calendarList() ?? []).find(item => item.id === (event?.calendarId ?? calendarId())))
  const editable = computed(() => isNew ? calendar.writableCalendars().length > 0 : !!current()?.writable)
  /** A repeating event is edited as a series; moving its dates from one occurrence would shift them all. */
  const datesLocked = !!event?.recurring
  const several = () => new Set(calendar.writableCalendars().map(item => item.accountId)).size > 1
  const choices = () => calendar.writableCalendars().map(item => ({
    value: String(item.id), label: several() && item.accountLabel ? `${item.name} · ${item.accountLabel}` : item.name,
  }))
  const hue = () => event ? calendar.hueOf(event) : calendar.hueOf(calendarId())
  const calendarName = () => event?.calendar || current()?.name || 'Calendar'

  /** Moving the start keeps the end after it, so the event never ends before it begins. */
  function moveStart(day: string, clock: string) {
    startDay.set(day)
    startTime.set(clock)
    if (endDay() < day) endDay.set(day)
    if (!allDay() && endDay() === day && endTime() <= clock) endTime.set(plusHour(clock))
  }
  // A new event starts with the user's default alerts for its kind, until the user changes them.
  const defaultAlerts = (allDayEvent: boolean): EventAlert[] => {
    const preferences = calendar.preferences.data()
    return ((allDayEvent ? preferences?.defaultAllDayAlerts : preferences?.defaultAlerts) ?? []).map(offset => ({ offset }))
  }
  const alerts = signal<EventAlert[]>(event ? event.alerts : defaultAlerts(allDay()))
  const alertsTouched = signal(false)
  if (isNew) effect(() => { const kind = allDay(); if (!alertsTouched()) untracked(() => alerts.set(defaultAlerts(kind))) })
  const alertsChanged = () => !event || JSON.stringify(alerts()) !== JSON.stringify(event.alerts)

  function draft(): EventDraft {
    const base = { calendarId: calendarId(), summary: summary().trim(), location: location().trim(), description: description(), allDay: allDay(), alerts: alerts() }
    return allDay()
      ? { ...base, start: startDay(), end: addDays(endDay(), 1) }
      : { ...base, start: zonedToIso(startDay(), startTime()), end: zonedToIso(endDay(), endTime()) }
  }
  const problem = computed(() => {
    if (!summary().trim()) return 'Add a title.'
    if (isNew && !calendarId()) return 'Choose a calendar.'
    const { start: from, end: to } = draft()
    if (allDay() ? to <= from : Date.parse(to) <= Date.parse(from)) return 'The end must be after the start.'
    return ''
  })
  async function submit() {
    if (problem() || busy()) return
    const value: Partial<EventDraft> = draft()
    // Repeating events keep their dates; only the details change.
    if (datesLocked) { delete value.start; delete value.end; delete value.allDay }
    if (event && value.calendarId === event.calendarId) delete value.calendarId
    // Unchanged alerts stay as the provider wrote them.
    if (!alertsChanged()) delete value.alerts
    const saved = await calendar.save(value, event?.objectId)
    if (saved) {
      if (isNew) calendar.selectDay(startDay())
      calendar.closeDialog()
    }
  }
  async function destroy(occurrence: boolean) {
    if (event && await calendar.remove(event, occurrence)) calendar.closeDialog()
  }

  const narrow = () => windowSize().width < 800
  // Whether the calendar takes writes is known once the calendar list loads, which can be after the dialog opens.
  const title = () => isNew ? 'New event' : editable() ? 'Edit event' : 'Event'
  const locked = () => !editable() || datesLocked

  const main = <View class="flex-1 min-w-0 gap-1">
    <View class="pb-3 mb-2 border-b border-border">
      <Input testID="event-title" accessibilityLabel="Title" placeholder="Add a title" value={summary()} readonly={!editable()} maxLength={500}
        onChange={e => summary.set(e.value)} onSubmit={() => void submit()}
        class={lookClass(focusRing + ' text-page font-semibold text-foreground-strong bg-transparent border-0 py-1.5 rounded-control')} />
    </View>
    <Row icon={calendarIcon.clock} top>
      <View class="gap-2.5">
        <View class="flex-row flex-wrap items-center gap-2">
          <DateField testID="event-start-day" label="Start date" value={startDay()} disabled={locked()} change={day => moveStart(day, startTime())} />
          {allDay() ? null : <ClockField testID="event-start-time" label="Start time" value={startTime()} disabled={locked()} change={clock => moveStart(startDay(), clock)} />}
          <Text class="text-small text-muted-foreground">to</Text>
          <DateField testID="event-end-day" label="End date" value={endDay()} disabled={locked()} change={day => endDay.set(day)} />
          {allDay() ? null : <ClockField testID="event-end-time" label="End time" value={endTime()} disabled={locked()} change={clock => endTime.set(clock)} />}
        </View>
        <View class="flex-row items-center gap-2" style={{ minHeight: 44 }}>
          <Switch testID="event-all-day" checked={allDay()} disabled={locked()} label="All day" change={value => allDay.set(value)} />
          <Text class="text-small text-foreground">All day</Text>
        </View>
        {datesLocked ? <View class="flex-row items-start gap-1.5">
          <Icon src={calendarIcon.repeat} size={13} />
          <Text class="flex-1 text-meta leading-[1.5] text-muted-foreground">This event repeats. Title, place and notes change every occurrence; dates are kept.</Text>
        </View> : null}
      </View>
    </Row>
    <Row icon={calendarIcon.mapPin}>
      <TextField testID="event-location" value={location()} change={value => location.set(value)} placeholder="Add a location" accessibilityLabel="Location"
        disabled={!editable()} class="bg-muted" />
    </Row>
    <Row icon={calendarIcon.calendar}>
      {isNew || editable()
        ? <Select testID="event-calendar" label="Calendar" value={String(calendarId())} items={choices()} change={value => chosenCalendar.set(Number(value))} class="bg-muted max-w-64" />
        : <View class="flex-row items-center gap-2"><CalDot hue={hue()} /><Text class="text-body text-foreground">{event?.calendar}</Text></View>}
    </Row>
    <Row icon={calendarIcon.bell} top>
      <AlertsEditor testID="event-alerts" alerts={alerts()} allDay={allDay()} readonly={!editable()}
        change={next => { alertsTouched.set(true); alerts.set(next) }} />
    </Row>
    <Row icon={calendarIcon.alignLeft} top>
      <TextField testID="event-notes" value={description()} change={value => description.set(value)} placeholder="Add notes" accessibilityLabel="Notes"
        multiline disabled={!editable()} class="bg-muted min-h-[180px]" inputClass={lookClass("text-lead leading-[1.6]")} />
    </Row>
  </View>

  const fact = (label: string, value: any) => <View class="gap-1 mt-1.5">
    <Text class="text-label text-muted-foreground">{label}</Text>
    {value}
  </View>
  const aside = <View class={narrow() ? 'pt-4 border-t border-border' : 'pl-5 border-l border-border'} style={{ width: narrow() ? undefined : 250 }}>
    <Text class="mb-2.5 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">Details</Text>
    {fact('Calendar', <View class="flex-row items-center gap-1.5"><CalDot hue={hue()} /><Text class="text-small text-foreground-strong">{calendarName()}</Text></View>)}
    {fact('When', <Text class="text-small text-foreground-strong">{dayLabel(startDay()) + (allDay() ? ' · All day' : ` · ${startTime()}–${endTime()}`)}</Text>)}
    {event && !event.allDay && eventDuration(event) ? fact('Duration', <Text class="text-small text-foreground-strong">{eventDuration(event)}</Text>) : null}
    {fact('Repeats', <Text class="text-small text-foreground-strong">{event?.recurring ? 'Yes' : 'No'}</Text>)}
    {fact('Alerts', <Text testID="event-alerts-fact" class="text-small text-foreground-strong">
      {alerts().length ? alerts().map(alert => alertLabel(alert, allDay())).join(', ') : 'None'}</Text>)}
    {fact('Time zone', <Text class="text-small text-foreground-strong">{event?.floating ? 'Floating' : DISPLAY_ZONE}</Text>)}
    {event?.location ? <View class="mt-3.5"><PlaceMap location={event.location} square /></View> : null}
    {!editable()
      ? <View class="flex-row items-start gap-1.5 mt-3"><Icon src={calendarIcon.lock} size={13} /><Text class="flex-1 text-meta text-muted-foreground">This calendar is read only.</Text></View>
      : problem() ? <Text testID="event-problem" class="mt-3 text-meta leading-[1.5] text-muted-foreground">{problem()}</Text> : null}
  </View>

  const footer = <View class="flex-1 flex-row flex-wrap items-center gap-2">
    {event && editable()
      ? <DeleteConfirm recurring={event.recurring} busy={calendar.removing()} remove={occurrence => void destroy(occurrence)}
        trigger={begin => <Button testID="event-delete" icon={calendarIcon.trash} label="Delete" variant="ghost" tone="error" disabled={busy()} press={begin} />} />
      : null}
    <View class="flex-1" />
    <Button label={editable() ? 'Cancel' : 'Close'} variant="ghost" tone="neutral" disabled={busy()} press={() => calendar.closeDialog()} />
    {editable() ? <Button testID="event-save" icon={calendarIcon.check} label={isNew ? 'Create' : 'Save'} loading={calendar.saving()} disabled={!!problem()} press={() => void submit()} /> : null}
  </View>

  return <Modal full testID="event-dialog" open title={title()} width={960} close={calendar.closeDialog} footer={footer}>
    {/* On a phone the dialog fills the screen and scrolls itself; elsewhere the body scrolls within a cap. */}
    <Scroll style={isPhone() ? undefined : { maxHeight: Math.min(640, windowSize().height - 220) }}>
      <View class={narrow() ? 'gap-4' : 'flex-row gap-6'}>
        {main}
        {aside}
      </View>
    </Scroll>
  </Modal>
}
