<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'
import { useQuery, useQueryCache } from '@pinia/colada'
import {
  defaultGroupwarePreferences,
  groupwareSyncIntervals,
  type GroupwarePreferences,
} from '../../shared/groupware'
const request = useRequestFetch()
const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
const key = [session.value?.user?.accountId || '', 'groupware-preferences']
const cache = useQueryCache()
const query = useQuery({
  key,
  query: () => request('/api/settings/groupware/preferences'),
  staleTime: 30_000,
})
// Loaded before rendering, so the server sends the form already filled in.
await query.refresh()
const form = ref<GroupwarePreferences>({ ...defaultGroupwarePreferences })
watch(
  query.data,
  (data, previous) => {
    const edited = previous && JSON.stringify(form.value) !== JSON.stringify(previous.preferences)
    if (data && !edited) form.value = { ...data.preferences }
  },
  { immediate: true },
)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const calendarOptions = computed(() => [
  { label: 'No preferred calendar', value: 0 },
  ...(query.data.value?.calendars || []).map(item => ({ label: item.name, value: item.id })),
])
const bookOptions = computed(() => [
  { label: 'No preferred address book', value: 0 },
  ...(query.data.value?.addressBooks || []).map(item => ({ label: item.name, value: item.id })),
])
async function save() {
  busy.value = true
  error.value = notice.value = ''
  try {
    const result = await $fetch('/api/settings/groupware/preferences', { method: 'PUT', body: form.value })
    form.value = { ...result.preferences }
    cache.setQueryData(key, result)
    await Promise.all(
      ['calendar-list', 'contacts-books', 'status'].map(kind =>
        cache.invalidateQueries({ key: [key[0]!, kind] }),
      ),
    )
    notice.value = 'Defaults and synchronization schedule saved.'
  } catch (caught: unknown) {
    error.value = requestErrorMessage(caught, 'Could not save groupware preferences.')
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section class="setting-group settings-form" aria-labelledby="groupware-defaults-heading">
    <h3 id="groupware-defaults-heading" class="setting-group-title">Defaults & synchronization</h3>
    <UAlert
      v-if="query.error.value"
      color="error"
      description="Preferences could not be loaded. Refresh before editing."
    />
    <form v-else-if="query.data.value" class="settings-form" @submit.prevent="save">
      <UFormField
        label="Default calendar"
        help="Selected for new events unless you choose another calendar. Existing events stay where they are."
        ><USelect
          :model-value="form.defaultCalendarId || 0"
          :items="calendarOptions"
          class="w-full"
          @update:model-value="value => (form.defaultCalendarId = Number(value) || null)"
      /></UFormField>
      <UFormField
        label="Default address book"
        help="Used for new contacts unless another address book is selected."
        ><USelect
          :model-value="form.defaultAddressBookId || 0"
          :items="bookOptions"
          class="w-full"
          @update:model-value="value => (form.defaultAddressBookId = Number(value) || null)"
      /></UFormField>
      <p v-if="!query.data.value.calendars.length && !query.data.value.addressBooks.length" class="muted">
        Connect a provider and let its first sync finish to choose destinations.
      </p>
      <UFormField
        label="Default sync interval"
        help="Accounts set to the default interval sync on this schedule, even when your browser is closed. Each account can choose its own."
        ><USelect v-model="form.syncIntervalMinutes" :items="groupwareSyncIntervals" class="w-full"
      /></UFormField>
      <p class="settings-note muted">
        Defaults also apply to MCP creates when no destination is specified. If no default is set, the AI must
        choose a destination explicitly.
      </p>
      <UAlert v-if="error" color="error" :description="error" />
      <p v-if="notice" role="status" class="muted">{{ notice }}</p>
      <div><UButton type="submit" :loading="busy">Save preferences</UButton></div>
    </form>
    <p v-else class="muted" role="status">Loading preferences…</p>
  </section>
</template>
