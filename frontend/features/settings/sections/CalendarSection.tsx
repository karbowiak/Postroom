// Calendar & contacts: default destinations, the default sync interval and event maps,
// saved as they change (GET/PATCH /api/configuration/calendar).
import { View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { loadFailed } from '../../../state/query'
import { useWorkspace } from '../../../state/workspace'
import { sharedKeys } from '../../../state/shared'
import { Button, Select, Switch } from '../../../ui/controls'
import { DISPLAY_ZONE } from '../../../data/calendar'
import type { EventAlert } from '../../../data/calendar'
import { AlertsEditor } from '../../calendar/AlertsEditor'
import { LoadError, Note, SettingsGroup, SettingsRow, useAutosave } from '../kit'
import { groupwareSyncIntervals } from './accountProviders'

type Preferences = Schemas['DavGroupwarePreferences']

export function CalendarSection() {
  const { api, queries, shared } = useWorkspace()
  const query = shared.calendarConfig()
  const calendars = queries.query(() => ['calendar', 'calendars'], () => api.get('/api/calendars'))
  const books = queries.query(() => ['contacts', 'books'], () => api.get('/api/address-books'))
  const preferences = useAutosave<Preferences>(() => query.data(), {
    save: async value => {
      const result = await api.patch('/api/configuration/calendar', {
        body: { ...value, defaultCalendar: value.defaultCalendar ?? null, defaultAddressBook: value.defaultAddressBook ?? null },
      })
      queries.setData(sharedKeys.calendarConfig, () => result)
      await Promise.all([queries.invalidate(['calendar']), queries.invalidate(['contacts']), queries.invalidate(['status'])])
      return { ...result }
    },
    fallback: 'Could not save calendar and contacts settings.',
  })
  const form = () => preferences.draft()
  const calendarOptions = () => [
    { label: 'No preferred calendar', value: '0' },
    ...(calendars.data() ?? []).map(item => ({ label: item.name, value: String(item.id), disabled: !item.writable })),
  ]
  const bookOptions = () => [
    { label: 'No preferred address book', value: '0' },
    ...(books.data() ?? []).map(item => ({ label: item.name, value: String(item.id), disabled: !item.writable })),
  ]
  const intervals = groupwareSyncIntervals.map(item => ({ label: item.label, value: String(item.value) }))

  const failed = loadFailed(query)
  return <View testID="settings-section-calendar" class="gap-4">
    {failed()
      ? <LoadError title="Calendar and contacts settings could not be loaded. Refresh before editing." error={query.error()} retry={() => void query.refetch()} />
      : !form() ? <Text accessibilityLiveRegion="polite" accessibilityState={{ busy: true }} class="text-small text-muted-foreground">Loading…</Text>
      : <SettingsGroup title="Defaults & sync" autosave={preferences} testID="groupware-preferences">
        <SettingsRow title="Default calendar" description="Selected for new events unless you choose another calendar. Existing events stay where they are.">
          <Select testID="default-calendar" label="Default calendar" class="w-[320px] max-w-full" value={String(form()!.defaultCalendar || 0)} items={calendarOptions()}
            change={value => preferences.change({ defaultCalendar: Number(value) || null })} />
        </SettingsRow>
        <SettingsRow title="Default address book" description="Used for new contacts unless another address book is selected.">
          <Select testID="default-address-book" label="Default address book" class="w-[320px] max-w-full" value={String(form()!.defaultAddressBook || 0)} items={bookOptions()}
            change={value => preferences.change({ defaultAddressBook: Number(value) || null })} />
        </SettingsRow>
        {!(calendars.data() ?? []).length && !(books.data() ?? []).length
          ? <Note class="my-3">Connect a calendar or contacts account under Accounts and let its first sync finish to choose destinations.</Note>
          : null}
        <Note class="mb-3">Defaults also apply to MCP creates when no destination is specified. If no default is set, the AI must choose a destination explicitly.</Note>
        <SettingsRow title="Default sync interval" description="Accounts set to the default interval sync on this schedule, even when your browser is closed. Each account can choose its own.">
          <Select testID="default-sync-interval" label="Default sync interval" class="w-[320px] max-w-full" value={String(form()!.syncIntervalMinutes)} items={intervals}
            change={value => preferences.change({ syncIntervalMinutes: Number(value) })} />
        </SettingsRow>
        <SettingsRow title="Show maps for event locations"
          description="Sends each event address to OpenStreetMap to show it on a map. When off, events show only links to map services."
          toggle={() => preferences.change({ eventMaps: !form()!.eventMaps })}>
          <Switch testID="show-event-maps" label="Show maps for event locations" checked={form()!.eventMaps}
            change={value => preferences.change({ eventMaps: value })} />
        </SettingsRow>
      </SettingsGroup>}
    {form() ? <SettingsGroup title="Alerts" testID="alert-preferences"
      description="New events start with these alerts; each event can change its own. Alerts reach your devices as notifications.">
      <SettingsRow title="Events" stacked>
        <AlertsEditor testID="default-alerts" allDay={false} alerts={form()!.defaultAlerts.map(offset => ({ offset }))}
          change={alerts => preferences.change({ defaultAlerts: offsets(alerts) })} />
      </SettingsRow>
      <SettingsRow title="All-day events" stacked>
        <AlertsEditor testID="default-all-day-alerts" allDay alerts={form()!.defaultAllDayAlerts.map(offset => ({ offset }))}
          change={alerts => preferences.change({ defaultAllDayAlerts: offsets(alerts) })} />
      </SettingsRow>
      <SettingsRow title="Time zone" description="All-day events, and events without a time zone, alert at these local times.">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text testID="alert-time-zone" class="text-body text-foreground">{form()!.timeZone ?? 'UTC'}</Text>
          {form()!.timeZone !== DISPLAY_ZONE
            ? <Button testID="alert-time-zone-use" label={`Use ${DISPLAY_ZONE}`} size="sm" variant="outline" tone="neutral"
              press={() => preferences.change({ timeZone: DISPLAY_ZONE })} />
            : null}
        </View>
      </SettingsRow>
    </SettingsGroup> : null}
  </View>
}

/** The default alerts' offsets: a default is always relative to the event's start. */
const offsets = (alerts: EventAlert[]) => alerts.flatMap(alert => alert.offset != null && !alert.fromEnd ? [alert.offset] : [])
