<script setup lang="ts">
import { useQueryCache } from '@pinia/colada'
import { useAccountId, useMailPreferences } from '~/composables/useAccountQuery'
import SettingsGroup from './SettingsGroup.vue'
import { useAutosave } from '~/composables/useAutosave'
import { defaultMailPreferences, type MailPreferences } from '../../shared/mail'
const cache = useQueryCache()
const key = [useAccountId(), 'mail-preferences']
const query = useMailPreferences()
const { data, error: loadError } = query
await query.refresh()
const current = computed(() => ({ ...defaultMailPreferences, ...data.value }))

/** Each group saves only its own fields; the server keeps the rest. Special folders are chosen per mailbox. */
function group<K extends keyof MailPreferences>(fields: K[], fallback: string) {
  return useAutosave(
    computed(
      () =>
        Object.fromEntries(fields.map(field => [field, current.value[field]])) as Pick<MailPreferences, K>,
    ),
    {
      save: async value => {
        const saved = await $fetch<MailPreferences>('/api/settings/mail', { method: 'PUT', body: value })
        cache.setQueryData(key, { ...saved, folders: { ...saved.folders } })
      },
      validate: value =>
        'signature' in value && String(value.signature).length > 10_000
          ? ({ signature: 'Use at most 10,000 characters.' } as Partial<Record<K, string>>)
          : {},
      delay: 1000,
      fallback,
    },
  )
}
const reading = group(['markReadDelay', 'mirrorLabels'], 'Could not save reading settings.')
const composing = group(['sendDelay', 'signature'], 'Could not save composing settings.')
const { draft: readingDraft } = reading
const { draft: composingDraft, errors: composingErrors } = composing
</script>
<template>
  <UAlert
    v-if="loadError"
    color="error"
    description="Mail settings could not be loaded. Refresh before editing."
  />
  <div v-else class="settings-stack mail-settings">
    <SettingsGroup form title="Reading" :autosave="reading">
      <UFormField
        label="Mark a message as read"
        help="Only while its content is open in the active browser tab. Marking it unread keeps it unread until you reopen it."
      >
        <USelect
          :model-value="readingDraft.markReadDelay === null ? -1 : readingDraft.markReadDelay"
          :items="[
            { label: 'Immediately', value: 0 },
            { label: 'After 3 seconds', value: 3 },
            { label: 'After 5 seconds', value: 5 },
            { label: 'After 10 seconds', value: 10 },
            { label: 'After 30 seconds', value: 30 },
            { label: 'Never automatically', value: -1 },
          ]"
          @update:model-value="
            value => reading.change({ markReadDelay: value === -1 ? null : Number(value) })
          "
        />
      </UFormField>
      <USwitch
        :model-value="readingDraft.mirrorLabels"
        label="Mirror tags as IMAP keywords"
        description="Accepted tags appear in other mail clients. Changes to known Postroom keywords sync back here; AI suggestions stay local."
        @update:model-value="value => reading.change({ mirrorLabels: value })"
      />
    </SettingsGroup>
    <SettingsGroup form title="Composing" :autosave="composing">
      <UFormField label="Undo send window" help="Mail stays in the Outbox until this delay expires."
        ><USelect
          :model-value="composingDraft.sendDelay"
          :items="
            [0, 5, 10, 20, 30].map(value => ({
              label: value ? `${value} seconds` : 'Send immediately',
              value,
            }))
          "
          @update:model-value="value => composing.change({ sendDelay: Number(value) })"
      /></UFormField>
      <UFormField label="Signature" :error="composingErrors.signature || undefined"
        ><UTextarea
          :model-value="composingDraft.signature"
          :rows="4"
          class="w-full"
          placeholder="Your signature"
          @update:model-value="value => composing.edit({ signature: String(value) })"
          @blur="composing.flush()"
      /></UFormField>
    </SettingsGroup>
  </div>
</template>
