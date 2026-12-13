// A compact month for jumping around, with its own paging (the reference's CalendarMiniMonth,
// after Apple Calendar's sidebar), and the week strip above a phone's day grid (CalendarWeekStrip).
import { effect, signal, View } from 'nsh'
import { Text } from '../../ui/text'
import { addMonths, dayLabel, isoWeek, monthGrid, monthLabel, spanDays, weekdayOf } from '../../data/calendar'
import { useWorkspace } from '../../state/workspace'
import { Button } from '../../ui/controls'
import { calendarIcon } from './parts'
import { focusRing } from '../../ui/theme'

export function MiniMonth() {
  const { calendar } = useWorkspace()
  const shown = signal(calendar.month())
  effect(() => shown.set(calendar.month()))
  const weeks = () => {
    const days = monthGrid(shown())
    return Array.from({ length: 6 }, (_, week) => days.slice(week * 7, week * 7 + 7))
  }
  return <View testID="mini-month" accessibilityLabel="Jump to a date" class="pt-3.5 px-1 pb-1 border-t border-border">
    <View class="flex-row items-center justify-between mb-1.5">
      <Button icon={calendarIcon.chevronLeft} variant="ghost" tone="neutral" size="xs" accessibilityLabel="Previous month" press={() => shown.set(addMonths(shown(), -1))} />
      <Text class="text-meta font-semibold text-foreground-strong">{monthLabel(shown())}</Text>
      <Button icon={calendarIcon.chevronRight} variant="ghost" tone="neutral" size="xs" accessibilityLabel="Next month" press={() => shown.set(addMonths(shown(), 1))} />
    </View>
    <View class="flex-row pb-1">
      <View style={{ width: 18 }} />
      {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(name => <Text class="flex-1 text-center text-tiny font-semibold text-muted-foreground">{name}</Text>)}
    </View>
    {weeks().map(week => <View class="flex-row items-center" style={{ marginBottom: 2 }}>
      <Text class="text-center text-tiny text-muted-foreground opacity-60 tabular-nums" style={{ width: 18 }}>{String(isoWeek(week[0]!))}</Text>
      {week.map(day => {
        const today = day === calendar.today()
        const selected = () => day === calendar.selectedDay()
        const outside = !day.startsWith(shown())
        const busy = () => calendar.busyDays().has(day)
        return <View class="flex-1 items-center">
          <View role="button" focusable accessibilityLabel={dayLabel(day)} accessibilityState={{ selected: selected() }} onPress={() => calendar.selectDay(day)}
            class={focusRing + ' ' + ('items-center justify-center rounded-full ' + (today ? 'bg-accent-fill ' : 'hover:bg-hover ') + (selected() && !today ? 'border-[1.5px] border-primary' : ''))}
            style={{ width: 24, height: 24 }}>
            <Text class={'text-label tabular-nums ' + (today ? 'font-bold text-primary-foreground' : outside ? 'font-medium text-muted-foreground opacity-60' : 'font-medium text-foreground-strong')}>{String(Number(day.slice(8, 10)))}</Text>
            {busy() ? <View class={'absolute rounded-full ' + (today ? 'bg-primary-foreground' : 'bg-primary')} style={{ bottom: 2, width: 3, height: 3 }} /> : null}
          </View>
        </View>
      })}
    </View>)}
  </View>
}

/** The week around the selected day, above a phone's Day and 3 days grid. A dot marks days with events. */
export function WeekStrip() {
  const { calendar } = useWorkspace()
  return <View testID="week-strip" accessibilityLabel="Week" class="flex-row px-2 pt-1.5 pb-2 border-b border-border">
    {spanDays('week', calendar.selectedDay()).map(day => {
      const selected = day === calendar.selectedDay()
      const today = day === calendar.today()
      return <View role="button" focusable accessibilityLabel={dayLabel(day)} accessibilityState={{ selected }} onPress={() => calendar.selectDay(day)}
        class={focusRing + ' flex-1 items-center gap-0.5 py-1'} style={{ minHeight: 44 }}>
        <Text class="text-label font-semibold text-muted-foreground">{weekdayOf(day).slice(0, 1)}</Text>
        <View class={'items-center justify-center rounded-full ' + (selected ? 'bg-accent-fill' : '')} style={{ width: 32, height: 32 }}>
          <Text class={'text-body font-semibold tabular-nums ' + (selected ? 'text-primary-foreground' : today ? 'text-primary' : 'text-foreground')}>{String(Number(day.slice(8, 10)))}</Text>
        </View>
        <View class={'rounded-full ' + (calendar.busyDays().has(day) ? 'bg-muted-foreground' : '')} style={{ width: 4, height: 4 }} />
      </View>
    })}
  </View>
}
