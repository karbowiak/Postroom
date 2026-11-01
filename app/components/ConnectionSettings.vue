<script setup lang="ts">
import type { ConnectionSecurity } from '../../shared/connections'
const { data, error: loadError, refresh } = await useFetch('/api/settings/connections')
const draft = reactive({
  host: data.value?.smtp.host || '',
  port: data.value?.smtp.port || 465,
  security: (data.value?.smtp.security || 'tls') as ConnectionSecurity,
  useMailCredentials: data.value?.smtp.useMailCredentials ?? true,
  user: data.value?.smtp.user || '',
  password: '',
})
const busy = ref(false)
const testing = ref(false)
const error = ref('')
const notice = ref('')
async function save(test = false) {
  busy.value = true
  testing.value = test
  error.value = notice.value = ''
  try {
    await $fetch('/api/settings/connections', { method: 'PUT', body: draft })
    draft.password = ''
    await refresh()
    notice.value = 'SMTP connection saved.'
    if (test) {
      await $fetch('/api/settings/smtp/test', { method: 'POST' })
      notice.value = 'SMTP login and TLS verified. No email was sent.'
    }
  } catch (caught: unknown) {
    error.value =
      (caught as { data?: { message?: string } }).data?.message ||
      'Could not save or verify the SMTP connection.'
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section class="setting-group settings-form" aria-labelledby="mail-connection-heading">
    <h3 id="mail-connection-heading" class="setting-group-title">Connections</h3>
    <UAlert
      v-if="loadError"
      color="error"
      description="Connections could not be loaded. Refresh before editing."
    />
    <template v-else>
      <template v-if="!data?.mail.host">
        <h4>Connect your mailbox</h4>
        <p class="muted">Postroom indexes and syncs one IMAP mailbox per account.</p>
        <MailConnect @connected="refresh()" />
      </template>
      <template v-else-if="data">
        <dl class="setting-facts">
          <dt>Incoming mail</dt>
          <dd>
            {{ data?.mail.host }}:{{ data?.mail.port }} ·
            {{ data?.mail.security === 'starttls' ? 'STARTTLS' : 'TLS' }}
          </dd>
          <dt>Login</dt>
          <dd>{{ data?.mail.user }}</dd>
        </dl>
        <details class="mail-reconnect">
          <summary>Changed your mail password? Reconnect</summary>
          <MailConnect
            reconnect
            :server="`${data?.mail.security === 'starttls' ? 'imap://' : ''}${data?.mail.host}:${data?.mail.port}`"
            :user="data?.mail.user"
            @connected="refresh()"
          />
        </details>
      </template>
      <form class="settings-form" @submit.prevent="save()">
        <h4>Outgoing mail · SMTP</h4>
        <div class="settings-form-grid">
          <UFormField label="SMTP server"
            ><UInput
              v-model="draft.host"
              required
              autocomplete="off"
              placeholder="smtp.example.com"
              class="w-full"
          /></UFormField>
          <UFormField label="Port"
            ><UInput v-model.number="draft.port" type="number" :min="1" :max="65535" required class="w-full"
          /></UFormField>
        </div>
        <UFormField label="Security"
          ><USelect
            v-model="draft.security"
            :items="[
              { label: 'TLS (usually port 465)', value: 'tls' },
              { label: 'STARTTLS (usually port 587)', value: 'starttls' },
            ]"
            class="w-full"
        /></UFormField>
        <USwitch v-model="draft.useMailCredentials" label="Use incoming mail login" />
        <template v-if="!draft.useMailCredentials">
          <UFormField label="SMTP username"
            ><UInput v-model="draft.user" required autocomplete="username" class="w-full"
          /></UFormField>
          <UFormField
            label="SMTP password"
            :help="
              data?.smtp.hasPassword
                ? 'Leave blank to keep the saved password for this server and username.'
                : undefined
            "
            ><UInput v-model="draft.password" type="password" autocomplete="new-password" class="w-full"
          /></UFormField>
        </template>
        <p class="settings-note muted">
          All connections require verified TLS. Credentials are encrypted in PostgreSQL for your account.
        </p>
        <UAlert v-if="error" color="error" :description="error" />
        <p v-if="notice" role="status" class="muted">{{ notice }}</p>
        <div class="settings-actions">
          <UButton type="submit" :loading="busy && !testing" :disabled="busy">Save SMTP</UButton
          ><UButton
            color="neutral"
            variant="outline"
            :disabled="busy"
            :loading="busy && testing"
            @click="save(true)"
            >Save and test</UButton
          >
        </div>
      </form>
    </template>
  </section>
</template>

<style scoped>
.mail-reconnect {
  margin-bottom: 16px;
}

.mail-reconnect > summary {
  margin-bottom: 12px;
  font-size: 13px;
  color: var(--muted);
  cursor: pointer;
}
</style>
