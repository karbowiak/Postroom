<script setup lang="ts">
import { useQueryCache } from '@pinia/colada'
import { useAccountId, useMailPreferences } from '~/composables/useAccountQuery'
import SettingsGroup from './SettingsGroup.vue'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { defaultMailPreferences, type MailPreferences } from '../../shared/mail'
const cache = useQueryCache()
const key = [useAccountId(), 'mail-preferences']
const query = useMailPreferences()
const { data, error: loadError } = query
await query.refresh()
const form = ref<MailPreferences>({
  ...defaultMailPreferences,
  ...data.value,
  folders: { ...(data.value?.folders || defaultMailPreferences.folders) },
})
const { busy, error, notice, act } = useSettingsAction()
const save = () =>
  act(
    'save',
    async () => {
      // Special folders are chosen per mailbox, under each account; they are not sent from here.
      const { folders: _folders, ...preferences } = form.value
      form.value = await $fetch<MailPreferences>('/api/settings/mail', { method: 'PUT', body: preferences })
      cache.setQueryData(key, { ...form.value, folders: { ...form.value.folders } })
      return 'Mail settings saved.'
    },
    'Could not save mail settings.',
  )
</script>
<template>
  <UAlert
    v-if="loadError"
    color="error"
    description="Mail settings could not be loaded. Refresh before editing."
  />
  <form v-else class="settings-stack" @submit.prevent="save">
    <SettingsGroup form title="Reading">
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
        label="Mirror tags as IMAP keywords"
        description="Accepted tags appear in other mail clients. Changes to known Postroom keywords sync back here; AI suggestions stay local."
      />
    </SettingsGroup>
    <SettingsGroup form title="Sending">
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
    </SettingsGroup>
    <UAlert v-if="error" color="error" :description="error" />
    <p v-if="notice" role="status" class="muted">{{ notice }}</p>
    <div><UButton type="submit" :loading="!!busy">Save mail settings</UButton></div>
  </form>
</template>
