<script setup lang="ts">
import { defaultMailPreferences, type MailPreferences } from '../../shared/mail'
const { data, error: loadError } = await useFetch('/api/settings/mail')
const { data: status } = await useFetch<any>('/api/status')
const form = ref<MailPreferences>({
  ...defaultMailPreferences,
  ...data.value,
  folders: { ...(data.value?.folders || defaultMailPreferences.folders) },
})
const busy = ref(false)
const testing = ref(false)
const error = ref('')
const notice = ref('')
const roles = ['archive', 'trash', 'junk', 'sent', 'drafts'] as const
// Select items cannot use ''. A numeric value stays distinct from every folder path.
const automaticFolder = 0
const options = computed(() => [
  { label: 'Detect from server', value: automaticFolder },
  ...(status.value?.mail.mailboxes || [])
    .filter((box: any) => box.selectable)
    .map((box: any) => ({ label: box.path, value: box.path })),
])
async function save() {
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    form.value = await $fetch<MailPreferences>('/api/settings/mail', { method: 'PUT', body: form.value })
    notice.value = 'Mail settings saved.'
  } catch (e: any) {
    error.value = e.data?.message || 'Could not save mail settings.'
  } finally {
    busy.value = false
  }
}
async function test() {
  testing.value = true
  error.value = ''
  notice.value = ''
  try {
    await save()
    if (error.value) return
    await $fetch('/api/settings/smtp/test', { method: 'POST' })
    notice.value = 'SMTP login and TLS connection verified. No email was sent.'
  } catch (e: any) {
    error.value = e.data?.message || 'SMTP connection failed.'
  } finally {
    testing.value = false
  }
}
</script>
<template>
  <UAlert
    v-if="loadError"
    color="error"
    description="Mail settings could not be loaded. Refresh before editing."
  />
  <form v-else class="settings-stack" @submit.prevent="save">
    <section class="setting-group settings-form">
      <h3 class="setting-group-title">Reading</h3>
      <UFormField
        label="Mark a message as read"
        help="Only while its content is open in the active browser tab. Marking it unread keeps it unread until you reopen it."
      >
        <USelect
          :model-value="form.markReadDelay === null ? -1 : form.markReadDelay"
          :items="[
            { label: 'Immediately', value: 0 },
            { label: 'After 3 seconds', value: 3 },
            { label: 'After 5 seconds', value: 5 },
            { label: 'After 10 seconds', value: 10 },
            { label: 'After 30 seconds', value: 30 },
            { label: 'Never automatically', value: -1 },
          ]"
          @update:model-value="value => (form.markReadDelay = value === -1 ? null : Number(value))"
        />
      </UFormField>
      <USwitch
        v-model="form.mirrorLabels"
        label="Mirror labels as IMAP keywords"
        description="Accepted labels appear in other mail clients. Changes to known Postroom keywords sync back here; AI suggestions stay local."
      />
    </section>
    <section class="setting-group settings-form">
      <h3 class="setting-group-title">Folders</h3>
      <p class="muted">Use the server's special folders, or choose where each action puts mail.</p>
      <div class="settings-form-grid">
        <UFormField v-for="role in roles" :key="role" :label="role[0]!.toUpperCase() + role.slice(1)"
          ><USelect
            :model-value="form.folders[role] || automaticFolder"
            :items="options"
            class="w-full"
            @update:model-value="
              value => (form.folders[role] = value === automaticFolder ? '' : String(value))
            "
        /></UFormField>
      </div>
    </section>
    <section class="setting-group settings-form">
      <h3 class="setting-group-title">Sending</h3>
      <p class="muted">SMTP uses your saved mail server and login. Connections require verified TLS.</p>
      <UFormField label="SMTP connection"
        ><USelect
          v-model="form.smtpPort"
          :items="[
            { label: '465 · TLS', value: 465 },
            { label: '587 · STARTTLS', value: 587 },
          ]"
      /></UFormField>
      <UFormField label="Undo send window" help="Mail stays in the Outbox until this delay expires."
        ><USelect
          v-model="form.sendDelay"
          :items="
            [0, 5, 10, 20, 30].map(value => ({
              label: value ? `${value} seconds` : 'Send immediately',
              value,
            }))
          "
      /></UFormField>
      <UFormField label="Signature"
        ><UTextarea
          v-model="form.signature"
          :rows="4"
          maxlength="10000"
          class="w-full"
          placeholder="Your signature"
      /></UFormField>
      <UButton variant="soft" color="neutral" :loading="testing" :disabled="busy" @click="test"
        >Save and test SMTP</UButton
      >
    </section>
    <UAlert v-if="error" color="error" :description="error" />
    <p v-if="notice" role="status" class="muted">{{ notice }}</p>
    <div><UButton type="submit" :loading="busy">Save mail settings</UButton></div>
  </form>
</template>
