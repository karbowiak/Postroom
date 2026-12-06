<script setup lang="ts">
const { data, refresh, error: loadError } = await useFetch('/api/settings/mail-rendering')
const busy = ref('')
const error = ref('')
async function remove(address: string) {
  busy.value = address
  error.value = ''
  try {
    await $fetch('/api/settings/mail-rendering', { method: 'DELETE', body: { address } })
    await refresh()
  } catch {
    error.value = 'Could not remove this sender. Try again.'
  } finally {
    busy.value = ''
  }
}
</script>
<template>
  <section class="mail-privacy-settings" aria-labelledby="mail-privacy-heading">
    <h2 id="mail-privacy-heading" class="sr-only">External email content</h2>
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
  </section>
</template>
