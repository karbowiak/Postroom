<script setup lang="ts">
import { useAccountId, useAccountQuery } from '~/composables/useAccountQuery'
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useAutosave } from '~/composables/useAutosave'
import { useQueryCache } from '@pinia/colada'
import {
  defaultGroupwarePreferences,
  groupwareSyncIntervals,
  type GroupwarePreferences,
} from '../../shared/groupware'
const accountId = useAccountId()
const key = [accountId, 'groupware-preferences']
const cache = useQueryCache()
const query = useAccountQuery(
  'groupware-preferences',
  request => request('/api/settings/groupware/preferences'),
  { staleTime: 30_000 },
)
// Loaded before rendering, so the server sends the form already filled in.
await query.refresh()
const preferences = useAutosave<GroupwarePreferences>(
  computed(() => query.data.value?.preferences || { ...defaultGroupwarePreferences }),
  {
    save: async value => {
      const result = await $fetch('/api/settings/groupware/preferences', { method: 'PUT', body: value })
      cache.setQueryData(key, result)
      await Promise.all(
        ['calendar-list', 'contacts-books', 'status'].map(kind =>
          cache.invalidateQueries({ key: [accountId, kind] }),
        ),
      )
      return { ...result.preferences }
    },
    fallback: 'Could not save calendar and contacts settings.',
  },
)
const { draft: form } = preferences
const calendarOptions = computed(() => [
  { label: 'No preferred calendar', value: 0 },
  ...(query.data.value?.calendars || []).map(item => ({ label: item.name, value: item.id })),
])
const bookOptions = computed(() => [
  { label: 'No preferred address book', value: 0 },
  ...(query.data.value?.addressBooks || []).map(item => ({ label: item.name, value: item.id })),
])
</script>
<template>
  <UAlert
    v-if="query.error.value"
    color="error"
    description="Calendar and contacts settings could not be loaded. Refresh before editing."
  />
  <SettingsGroup v-else title="Defaults &amp; sync" :autosave="preferences">
    <SettingsRow
      title="Default calendar"
      description="Selected for new events unless you choose another calendar. Existing events stay where they are."
    >
      <USelect
        :model-value="form.defaultCalendarId || 0"
        :items="calendarOptions"
        aria-label="Default calendar"
        class="setting-field"
        @update:model-value="value => preferences.change({ defaultCalendarId: Number(value) || null })"
      />
    </SettingsRow>
    <SettingsRow
      title="Default address book"
      description="Used for new contacts unless another address book is selected."
    >
      <USelect
        :model-value="form.defaultAddressBookId || 0"
        :items="bookOptions"
        aria-label="Default address book"
        class="setting-field"
        @update:model-value="value => preferences.change({ defaultAddressBookId: Number(value) || null })"
      />
    </SettingsRow>
    <p
      v-if="!query.data.value?.calendars.length && !query.data.value?.addressBooks.length"
      class="settings-note muted"
    >
      Connect a calendar or contacts account under Accounts and let its first sync finish to choose
      destinations.
    </p>
    <p class="settings-note muted">
      Defaults also apply to MCP creates when no destination is specified. If no default is set, the AI must
      choose a destination explicitly.
    </p>
    <SettingsRow
      title="Default sync interval"
      description="Accounts set to the default interval sync on this schedule, even when your browser is closed. Each account can choose its own."
    >
      <USelect
        :model-value="form.syncIntervalMinutes"
        :items="groupwareSyncIntervals"
        aria-label="Default sync interval"
        class="setting-field"
        @update:model-value="value => preferences.change({ syncIntervalMinutes: Number(value) })"
      />
    </SettingsRow>
    <SettingsRow
      title="Show maps for event locations"
      description="Sends each event address to OpenStreetMap to show it on a map. When off, events show only links to map services."
    >
      <USwitch
        :model-value="form.showEventMaps"
        aria-label="Show maps for event locations"
        @update:model-value="value => preferences.change({ showEventMaps: value })"
      />
    </SettingsRow>
  </SettingsGroup>
</template>
