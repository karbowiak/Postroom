<script setup lang="ts">
const { data, error: loadError, refresh } = await useFetch('/api/settings/connections')
const draft = reactive({
  url: data.value?.nextcloud.url || '',
  user: data.value?.nextcloud.user || '',
  password: '',
})
const busy = ref(false)
const testing = ref(false)
const error = ref('')
const notice = ref('')
const dirty = computed(() => !!draft.password || draft.user !== data.value?.nextcloud.user)
async function submit(save: boolean) {
  if (save) busy.value = true
  else testing.value = true
  error.value = ''
  notice.value = ''
  try {
    if (save) {
      await $fetch('/api/settings/connections', { method: 'PUT', body: draft })
      draft.password = ''
      await refresh()
      notice.value = 'Nextcloud connected. Calendar and contact synchronization has started.'
    } else {
      const result = await $fetch('/api/settings/connections/test', { method: 'POST', body: draft })
      notice.value = `Connected: ${result.calendars} calendars and ${result.addressBooks} address books.`
    }
  } catch (e: any) {
    error.value = e.data?.message || 'Connection failed. Check your username and app password.'
  } finally {
    busy.value = false
    testing.value = false
  }
}
</script>
<template>
  <section aria-labelledby="connections-heading">
    <h2 id="connections-heading" class="sr-only">Connected accounts</h2>
    <p class="muted">
      Connections belong to your Postroom account. Background sync continues when you close the browser.
    </p>
    <UAlert
      v-if="loadError"
      color="error"
      title="Connections could not be loaded"
      description="Refresh before editing these settings."
    />
    <template v-else>
      <div class="connection-summary">
        <UIcon name="i-lucide-mail" />
        <div>
          <h3>Mail</h3>
          <p>{{ data?.mail.user }}</p>
          <p class="muted">{{ data?.mail.host }}:{{ data?.mail.port }} · TLS</p>
        </div>
        <UBadge color="neutral" variant="subtle">IMAP login</UBadge>
      </div>
      <p class="settings-note muted">
        Signing in verifies your mail password and updates the stored connection credentials.
      </p>
      <form class="settings-form connection-form" @submit.prevent="submit(true)">
        <h3>Nextcloud</h3>
        <UFormField label="Server" help="The server address is managed by the Postroom instance operator."
          ><UInput v-model="draft.url" readonly type="url" class="w-full"
        /></UFormField>
        <UFormField label="Username"
          ><UInput v-model="draft.user" required autocomplete="username" class="w-full"
        /></UFormField>
        <UFormField
          label="App password"
          :help="
            data?.nextcloud.hasPassword
              ? 'Leave blank to keep your saved password.'
              : 'Create an app password in Nextcloud → Personal settings → Security.'
          "
          ><UInput
            v-model="draft.password"
            type="password"
            autocomplete="new-password"
            :required="!data?.nextcloud.hasPassword || draft.user !== data?.nextcloud.user"
            class="w-full"
        /></UFormField>
        <p class="settings-note muted">
          Credentials are encrypted in SQLite. Calendars and contacts refresh every five minutes.
        </p>
        <UAlert v-if="error" color="error" :description="error" />
        <p v-if="notice" class="success-text" role="status">{{ notice }}</p>
        <div class="settings-actions">
          <UButton type="submit" :loading="busy" :disabled="!dirty">Save connection</UButton
          ><UButton variant="outline" color="neutral" :loading="testing" @click="submit(false)"
            >Test connection</UButton
          ><span v-if="dirty" class="muted">Unsaved changes</span>
        </div>
      </form>
    </template>
  </section>
</template>
