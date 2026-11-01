<script setup lang="ts">
const { data, error: loadError, refresh } = await useFetch('/api/settings/groupware')
const provider = ref<'generic' | 'nextcloud'>(data.value?.provider || 'generic')
function connection(value: { url: string; user: string; hasPassword: boolean } | null | undefined) {
  return {
    enabled: !!value,
    url: value?.url || '',
    user: value?.user || data.value?.user || '',
    password: '',
  }
}
const nextcloud = reactive(connection(data.value?.nextcloud))
const caldav = reactive(connection(data.value?.caldav))
const carddav = reactive(connection(data.value?.carddav))
const services = [
  { key: 'caldav', label: 'Calendar · CalDAV', draft: caldav },
  { key: 'carddav', label: 'Contacts · CardDAV', draft: carddav },
] as const
const busy = ref(false)
const pendingAction = ref('')
const error = ref('')
const notice = ref('')
async function submit(action: 'save' | 'test' | 'disconnect') {
  busy.value = true
  pendingAction.value = action
  error.value = notice.value = ''
  const body =
    provider.value === 'nextcloud'
      ? { provider: 'nextcloud', nextcloud }
      : {
          provider: 'generic',
          caldav: caldav.enabled ? caldav : null,
          carddav: carddav.enabled ? carddav : null,
        }
  try {
    if (action === 'disconnect') {
      await $fetch('/api/settings/groupware', { method: 'DELETE' })
      for (const draft of [nextcloud, caldav, carddav]) {
        draft.password = ''
        draft.enabled = false
      }
      notice.value = 'Groupware disconnected. Its local cache was removed; server data is unchanged.'
    } else if (action === 'test') {
      const result = await $fetch('/api/settings/groupware/test', { method: 'POST', body })
      notice.value = `Connected: ${result.calendars} calendars and ${result.addressBooks} address books. No changes saved.`
    } else {
      await $fetch('/api/settings/groupware', { method: 'PUT', body })
      for (const draft of [nextcloud, caldav, carddav]) draft.password = ''
      notice.value = 'Groupware connected. Calendar and contact synchronization has started.'
    }
    await refresh()
  } catch (caught: unknown) {
    error.value =
      (caught as { data?: { message?: string } }).data?.message ||
      'Connection failed. Check the server address, username and app password.'
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <div class="settings-stack">
    <UAlert
      v-if="loadError"
      color="error"
      description="Groupware settings could not be loaded. Refresh before editing."
    />
    <form v-else class="settings-stack" @submit.prevent="submit('save')">
      <section class="setting-group settings-form">
        <h3 class="setting-group-title">Provider</h3>
        <UFormField label="Connect calendars and contacts"
          ><USelect
            v-model="provider"
            :items="[
              { label: 'CalDAV / CardDAV', value: 'generic' },
              { label: 'Nextcloud', value: 'nextcloud' },
            ]"
            class="w-full"
        /></UFormField>
        <p class="muted">
          {{
            provider === 'nextcloud'
              ? 'CalDAV and CardDAV with Nextcloud sharing, publishing and calendar trash. Availability still depends on server permissions.'
              : 'Standard calendar and contact features. CalDAV and CardDAV can use different providers. Nextcloud sharing, publishing and trash are unavailable.'
          }}
        </p>
      </section>
      <section v-if="provider === 'nextcloud'" class="setting-group settings-form">
        <h3 class="setting-group-title">Nextcloud account</h3>
        <UFormField label="Server URL" help="Your Nextcloud base URL, including a subdirectory if used."
          ><UInput
            v-model="nextcloud.url"
            type="url"
            required
            placeholder="https://cloud.example.com"
            class="w-full"
        /></UFormField>
        <UFormField label="Username"
          ><UInput v-model="nextcloud.user" autocomplete="username" required class="w-full"
        /></UFormField>
        <UFormField
          label="App password"
          help="Create an app password in Nextcloud → Personal settings → Security. Leave blank to keep the saved password for this server and username."
          ><UInput v-model="nextcloud.password" type="password" autocomplete="new-password" class="w-full"
        /></UFormField>
      </section>
      <template v-else>
        <section v-for="service in services" :key="service.key" class="setting-group settings-form">
          <USwitch v-model="service.draft.enabled" :label="service.label" />
          <template v-if="service.draft.enabled">
            <UFormField
              label="Server URL"
              help="Use the HTTPS DAV service URL provided by your host. Discovery stays on this server."
              ><UInput
                v-model="service.draft.url"
                type="url"
                required
                placeholder="https://dav.example.com"
                class="w-full"
            /></UFormField>
            <UFormField label="Username"
              ><UInput v-model="service.draft.user" autocomplete="username" required class="w-full"
            /></UFormField>
            <UFormField
              label="Password or app password"
              help="Leave blank to keep the saved password for this service, server and username."
              ><UInput
                v-model="service.draft.password"
                type="password"
                autocomplete="new-password"
                class="w-full"
            /></UFormField>
          </template>
        </section>
      </template>
      <p class="settings-note muted">
        Connections belong to your account. Credentials are encrypted in PostgreSQL. Changing a provider
        removes its local cache and fetches the new account; defaults for that service are cleared.
      </p>
      <UAlert v-if="error" color="error" :description="error" />
      <p v-if="notice" role="status" class="muted">{{ notice }}</p>
      <div class="settings-actions">
        <UButton type="submit" :loading="busy && pendingAction === 'save'" :disabled="busy"
          >Save connection</UButton
        ><UButton
          variant="outline"
          color="neutral"
          :disabled="busy"
          :loading="busy && pendingAction === 'test'"
          @click="submit('test')"
          >Test connection</UButton
        ><UButton
          v-if="data?.configured"
          color="error"
          variant="ghost"
          :disabled="busy"
          :loading="busy && pendingAction === 'disconnect'"
          @click="submit('disconnect')"
          >Disconnect</UButton
        >
      </div>
    </form>
    <GroupwarePreferences />
  </div>
</template>
