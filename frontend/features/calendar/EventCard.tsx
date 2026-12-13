// The event card beside a pressed event (the reference's CalendarEventCard in its popover) and the
// two-step delete (EventDeleteConfirm). The place's map is ui/PlaceMap.tsx.
import { elevation } from '../../ui/theme'
import { signal, View } from 'nsh'
import { Text } from '../../ui/text'
import { dayLabel, eventDuration, eventMoment, eventTimeRange } from '../../data/calendar'
import type { CalendarEvent } from '../../data/calendar'
import { useWorkspace } from '../../state/workspace'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/primitives'
import { PlaceMap } from '../../ui/PlaceMap'
import { calColor, calendarIcon, calInk, CalDot } from './parts'
import { lookClass } from '../../ui/look'
import { readingStyle } from '../../ui/fonts'

/** Delete, then a confirmation in place: "Delete this event?" with Delete and Cancel. */
export function DeleteConfirm(props: { recurring: boolean; busy?: boolean; confirmLabel?: string; prompt?: string; trigger: (begin: () => void) => any; remove: (occurrence: boolean) => void }) {
  const confirming = signal(false)
  return <>{confirming()
    ? <View class="flex-1 flex-row flex-wrap items-center gap-1.5">
      {props.prompt ? <Text class="flex-1 text-small font-semibold text-foreground-strong">{props.prompt}</Text> : null}
      {props.recurring ? <Button label="This occurrence" tone="error" variant="soft" size="sm" loading={props.busy} press={() => props.remove(true)} /> : null}
      <Button testID="confirm-delete" label={props.recurring ? 'Whole series' : props.confirmLabel ?? 'Confirm delete'} tone="error" size="sm" loading={props.busy} press={() => props.remove(false)} />
      <Button label="Cancel" variant="ghost" tone="neutral" size="sm" press={() => confirming.set(false)} />
    </View>
    : props.trigger(() => confirming.set(true))}</>
}

export function EventCard(props: { event: CalendarEvent }) {
  const { calendar } = useWorkspace()
  const event = () => props.event
  const hue = () => calendar.hueOf(event())
  const duration = () => !event().allDay ? eventDuration(event()) : ''
  return <View testID="event-card" accessibilityLabel="Event" class={lookClass('bg-card rounded-card border border-border ' + elevation.floating() + ' overflow-hidden')}
    style={{ width: 360, maxWidth: '100%', borderTopWidth: 4, borderTopColor: calColor(hue()) }}>
    <View class="flex-row items-start gap-1 pl-4 pr-3 pt-3.5 pb-2">
      <Text class="flex-1 min-w-0 text-heading font-semibold text-foreground-strong">{event().summary || 'Untitled event'}</Text>
      <Button icon={calendarIcon.maximize} variant="ghost" tone="neutral" size="xs" accessibilityLabel="Open event" press={() => calendar.expand(event())} />
      <Button icon={calendarIcon.close} variant="ghost" tone="neutral" size="xs" accessibilityLabel="Close" press={calendar.closePeek} />
    </View>
    <View class="gap-2 px-4 pb-3">
      <View class="flex-row gap-2.5">
        <View class="items-center justify-center" style={{ width: 18, height: 20 }}><Icon src={calendarIcon.clock} size={15} color={calInk(hue())} /></View>
        <Text class="flex-1 text-small text-foreground-strong leading-5">
          {`${dayLabel(eventMoment(event().start).day)} · ${eventTimeRange(event())}`}
          {duration() ? <Text class="text-muted-foreground">{' · ' + duration()}</Text> : null}
        </Text>
      </View>
      {event().location ? <View class="flex-row gap-2.5">
        <View class="items-center justify-center" style={{ width: 18, height: 20 }}><Icon src={calendarIcon.mapPin} size={15} color={calInk(hue())} /></View>
        <Text class="flex-1 text-small text-foreground-strong leading-5">{event().location}</Text>
      </View> : null}
      <View class="flex-row gap-2.5 items-center">
        <View class="items-center justify-center" style={{ width: 18, height: 20 }}><CalDot hue={hue()} /></View>
        <Text class="text-small text-foreground-strong">{event().calendar}</Text>
        {event().recurring ? <View class="flex-row items-center gap-1 px-2 rounded-full bg-muted">
          <Icon src={calendarIcon.repeat} size={11} /><Text class="text-label text-muted-foreground">Repeats</Text>
        </View> : null}
      </View>
    </View>
    {event().location ? <View class="px-4 pb-3"><PlaceMap location={event().location} /></View> : null}
    {event().description ? <View class="mx-4 mb-3 pt-2.5 border-t border-border">
      <Text class="text-muted-foreground line-clamp-4" style={readingStyle()}>{event().description}</Text>
    </View> : null}
    {calendar.writable(event()) ? <View class="flex-row flex-wrap items-center gap-1.5 pl-4 pr-3 pt-2.5 pb-3 bg-muted/50 border-t border-border">
      <DeleteConfirm recurring={event().recurring} confirmLabel="Delete" prompt={event().recurring ? 'Delete which?' : 'Delete this event?'}
        busy={calendar.removing()} remove={occurrence => void calendar.remove(event(), occurrence)}
        trigger={begin => <>
          <Button icon={calendarIcon.pencil} label="Edit" variant="soft" size="sm" press={() => calendar.expand(event())} />
          <Button icon={calendarIcon.trash} label="Delete" variant="ghost" tone="error" size="sm" press={begin} />
        </>} />
    </View> : null}
  </View>
}
