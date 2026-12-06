<script setup lang="ts">
import { useAccountQuery } from '~/composables/useAccountQuery'
import SettingsGroup from './SettingsGroup.vue'
import { useSettingsAction } from '~/composables/useSettingsAction'
const query = useAccountQuery('mail-rendering', request => request('/api/settings/mail-rendering'))
const { data, refetch: refresh, error: loadError } = query
await query.refresh()
const { busy, error, act } = useSettingsAction(refresh)
const remove = (address: string) =>
  act(
    address,
    async () => {
      await $fetch('/api/settings/mail-rendering', { method: 'DELETE', body: { address } })
    },
    'Could not remove this sender. Try again.',
  )
</script>
<template>
  <SettingsGroup
    class="mail-privacy-settings setting-group-padded"
    title-hidden
    title="External email content"
  >
    <p class="muted">
      External content is blocked by default. Mail from these exact sender addresses loads it automatically
      when the receiving server verified the sender with DMARC, or with DKIM for the sender's domain. Email
      scripts and embedded pages remain disabled.
    </p>
    <UAlert
      v-if="loadError || error"
      color="error"
      :description="error || 'Sender preferences could not be loaded.'"
    />
    <ul v-if="data?.senders.length" class="trusted-sender-list">
      <li v-for="sender in data.senders" :key="sender.address">
        <span>{{ sender.address }}</span><UButton
          variant="ghost"
          color="neutral"
          :loading="busy === sender.address"
          @click="remove(sender.address)"
          >Remove</UButton
        >
      </li>
    </ul>
    <p v-else-if="!loadError" class="muted">No senders are always allowed.</p>
  </SettingsGroup>
</template>
