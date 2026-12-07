<script setup lang="ts">
import { formatDateTime } from '~/utils/dates'
import { senderNoticeText } from '~/utils/mail-reporter'
import type { MailReporterStatus } from '../../shared/mail-reporter'

const props = defineProps<{ mailAccountId: number }>()
const path = () => `/api/settings/mail/accounts/${props.mailAccountId}/reporter` as const
const query = useAccountQuery(
  () => ['mail-reporter', props.mailAccountId],
  request => request<MailReporterStatus>(path()),
  { staleTime: 0 },
)
await query.refresh()
const { data, error: loadError } = query
const { busy, error, notice, act } = useSettingsAction(query.refetch)

const suggestedId = computed(() => data.value?.evidence.id || data.value?.history?.id || '')
const id = ref('')
watch(
  data,
  status => {
    id.value = status?.pinnedId || suggestedId.value
  },
  { immediate: true },
)
const summary = computed(() => {
  const status = data.value
  if (!status) return ''
  if (status.activeId) {
    return status.source === 'manual'
      ? `Confirmed ID ${status.activeId}. Expires ${formatDateTime(status.pinExpiresAt!)}.`
      : `Learned ID ${status.activeId} from new Inbox deliveries.`
  }
  return status.reason ? senderNoticeText[status.reason] : ''
})

type Change = { action: 'pin'; id: string } | { action: 'reset' } | { action: 'history'; enabled: boolean }

function save(body: Change) {
  return act(
    body.action,
    async () => {
      await $fetch(path(), { method: 'PUT', body })
      return body.action === 'pin' ? 'Receiving server ID saved.' : undefined
    },
    'Could not save receiving server settings.',
  )
}
</script>

<template>
  <SettingsGroup title="Receiving server">
    <UAlert
      v-if="loadError || error"
      color="error"
      variant="soft"
      :description="error || 'Could not load receiving server settings.'"
    />
    <template v-if="data">
      <SettingsRow title="Server ID" stacked>
        <template #description>
          <span class="wrap-anywhere">{{ summary }}</span>
          <span v-if="data.checkedAt">
            {{ data.evidence.supportingMessages }} of {{ data.evidence.messages }} recent Inbox deliveries
            name the leading ID, across {{ data.evidence.supportingDomains }} of
            {{ data.evidence.domains }} domains. Checked {{ formatDateTime(data.checkedAt) }}.
          </span>
        </template>
      </SettingsRow>
      <template v-if="data.reason !== 'unavailable'">
        <SettingsRow
          title="Check recent filed mail"
          description="Look in Archive and other folders for a suggested server ID."
        >
          <USwitch
            :model-value="data.includeHistory"
            :disabled="!!busy"
            aria-label="Check recent filed mail"
            @update:model-value="save({ action: 'history', enabled: $event })"
          />
        </SettingsRow>
        <SettingsRow
          v-if="data.history"
          :title="data.history.id ? 'Suggested ID from folder history' : 'Folder history suggests no ID'"
          stacked
        >
          <template #description>
            <span v-if="data.history.id" class="wrap-anywhere">{{ data.history.id }}</span>
            <span>
              {{ data.history.supportingMessages }} of {{ data.history.messages }} messages name the leading
              ID, across {{ data.history.supportingDomains }} of {{ data.history.domains }} domains.
            </span>
          </template>
        </SettingsRow>
        <SettingsRow stacked>
          <UFormField
            label="Confirm a receiving server ID"
            help="Use the ID configured on your receiving server. Confirm that it removes incoming reports that claim this ID."
          >
            <UInput
              v-model="id"
              maxlength="255"
              autocomplete="off"
              autocapitalize="off"
              :spellcheck="false"
              placeholder="mx.example.com"
              class="w-full"
              @keydown.enter.prevent="id.trim() && save({ action: 'pin', id })"
            />
          </UFormField>
          <div class="settings-actions">
            <UButton
              type="button"
              variant="soft"
              :loading="busy === 'pin'"
              :disabled="!id.trim() || !!busy"
              @click="save({ action: 'pin', id })"
              >Confirm ID</UButton
            >
            <UButton
              v-if="data.pinnedId || data.reason === 'confirmation-required'"
              type="button"
              variant="ghost"
              color="neutral"
              :loading="busy === 'reset'"
              :disabled="!!busy"
              @click="save({ action: 'reset' })"
              >Reset to automatic</UButton
            >
          </div>
          <p v-if="notice" role="status" class="muted">{{ notice }}</p>
        </SettingsRow>
      </template>
    </template>
  </SettingsGroup>
</template>
