// An event's alerts, any number of them, each a choice of Apple Calendar's presets or a custom time
// before or after the event. The event dialog edits an event's; Settings → Calendar edits the
// alerts new events start with. An alert made elsewhere that is not a preset keeps its own label.
import { signal, View } from 'nsh'
import { allDayAlertPresets, alertLabel, timedAlertPresets } from '../../data/calendar'
import type { EventAlert } from '../../data/calendar'
import { Button, Select, TextField } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { Text } from '../../ui/text'

const key = (alert: EventAlert) => JSON.stringify([alert.offset ?? null, !!alert.fromEnd, alert.at ?? null])
const fromKey = (value: string): EventAlert => {
  const [offset, fromEnd, at] = JSON.parse(value) as [number | null, boolean, string | null]
  return { offset, fromEnd, at }
}

const units = [
  { value: '60', label: 'minutes' },
  { value: '3600', label: 'hours' },
  { value: '86400', label: 'days' },
  { value: '604800', label: 'weeks' },
]

export function AlertsEditor(props: {
  alerts: EventAlert[]
  allDay: boolean
  change: (alerts: EventAlert[]) => void
  readonly?: boolean
  testID?: string
}) {
  const presets = () => props.allDay ? allDayAlertPresets : timedAlertPresets
  // The alert a custom time is being set for: its place in the list, or the next one when adding.
  const custom = signal<number | null>(null)
  const amount = signal('15')
  const unit = signal('60')
  const after = signal(false)

  const choices = (alert: EventAlert) => [
    ...(alert.at || alert.fromEnd || !presets().includes(alert.offset ?? NaN)
      ? [{ value: key(alert), label: alertLabel(alert, props.allDay) }] : []),
    ...presets().map(offset => ({ value: key({ offset }), label: alertLabel({ offset }, props.allDay) })),
    { value: 'custom', label: 'Custom…' },
  ]
  const replace = (index: number, alert: EventAlert) => props.change(props.alerts.map((item, at) => at === index ? alert : item))
  const remove = (index: number) => props.change(props.alerts.filter((_, at) => at !== index))
  const add = () => {
    const unused = presets().find(offset => !props.alerts.some(alert => !alert.at && !alert.fromEnd && alert.offset === offset))
    props.change([...props.alerts, { offset: unused ?? presets()[0]! }])
  }
  const applyCustom = () => {
    const count = Number(amount())
    const index = custom()
    if (!Number.isFinite(count) || count < 0 || index === null) return
    const offset = Math.round(count * Number(unit())) * (after() ? 1 : -1)
    if (index >= props.alerts.length) props.change([...props.alerts, { offset }])
    else replace(index, { offset })
    custom.set(null)
  }

  if (props.readonly) {
    return <Text testID={props.testID} class="text-body text-foreground">
      {props.alerts.length ? props.alerts.map(alert => alertLabel(alert, props.allDay)).join(', ') : 'No alerts'}
    </Text>
  }
  return <View testID={props.testID} class="gap-2">
    {props.alerts.map((alert, index) => <View class="flex-row items-center gap-1.5">
      <Select testID={`alert-${index}`} label={`Alert ${index + 1}`} value={key(alert)} items={choices(alert)} class="bg-muted max-w-64"
        change={value => value === 'custom' ? custom.set(index) : replace(index, fromKey(value))} />
      <Button testID={`alert-remove-${index}`} icon={icon.close} variant="ghost" tone="neutral" size="sm"
        accessibilityLabel={`Remove alert ${index + 1}`} press={() => remove(index)} />
    </View>)}
    {custom() !== null ? <View testID="alert-custom" class="flex-row flex-wrap items-center gap-1.5">
      <TextField testID="alert-custom-amount" value={amount()} change={amount.set} keyboardType="number-pad" accessibilityLabel="Amount" class="bg-muted w-16" />
      <Select testID="alert-custom-unit" label="Unit" value={unit()} items={units} change={unit.set} class="bg-muted" />
      <Select testID="alert-custom-side" label="Before or after" value={after() ? 'after' : 'before'} change={value => after.set(value === 'after')}
        items={[{ value: 'before', label: 'before' }, { value: 'after', label: 'after' }]} class="bg-muted" />
      <Button testID="alert-custom-apply" label="Set" size="sm" press={applyCustom} />
      <Button label="Cancel" size="sm" variant="ghost" tone="neutral" press={() => custom.set(null)} />
    </View> : null}
    <View class="flex-row gap-1.5">
      <Button testID="alert-add" label={props.alerts.length ? 'Add alert' : 'Add an alert'} icon={icon.plus} size="sm" variant="ghost" tone="neutral" press={add} />
      <Button testID="alert-add-custom" label="Custom" size="sm" variant="ghost" tone="neutral" press={() => custom.set(props.alerts.length)} />
    </View>
  </View>
}
