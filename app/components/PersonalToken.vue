<script setup lang="ts">
import { useClipboardCopy } from '~/composables/useClipboardCopy'
const token = ref('')
const busy = ref(false)
const error = ref('')
const copied = ref(false)
const write = ref(false)
const send = ref(false)
const calendarWrite = ref(false)
const contactsWrite = ref(false)
const granted = ref<string[]>([])
async function generate() {
  busy.value = true
  error.value = ''
  copied.value = false
  try {
    const result = await $fetch('/api/settings/token', {
      method: 'POST',
      body: {
        write: write.value,
        send: send.value,
        calendarWrite: calendarWrite.value,
        contactsWrite: contactsWrite.value,
      },
    })
    token.value = result.token
    granted.value = result.scopes
  } catch {
    error.value = 'Could not create an access token. Try again.'
  } finally {
    busy.value = false
  }
}
const copyText = useClipboardCopy()
async function copy() {
  if (
    await copyText(token.value, {
      onFailure: () => {
        error.value = 'Select and copy the token from the field.'
      },
    })
  ) {
    copied.value = true
  }
}
</script>
<template>
  <section class="personal-token" aria-labelledby="personal-token-heading">
    <h2 id="personal-token-heading" class="sr-only">Personal MCP token</h2>
    <p class="muted">
      For local clients, use this token as a Bearer credential. Choose which operations it can perform.
      Creating a new token revokes your previous personal token.
    </p>
    <UCheckbox
      v-model="write"
      label="Allow mail changes"
      description="Read state, flags, labels, moving mail and drafts."
    />
    <UCheckbox
      v-model="send"
      label="Allow sending mail"
      description="Includes mail changes. Your MCP client controls per-action confirmation."
    />
    <UCheckbox
      v-model="calendarWrite"
      label="Allow calendar changes"
      description="Events, recurrence, tasks, attendee invitations, calendar management and sharing."
    />
    <UCheckbox
      v-model="contactsWrite"
      label="Allow contact changes"
      description="Contacts, reviewed merges, groups, address books and sharing."
    />
    <p v-if="token" class="muted">Granted: {{ granted.join(', ') }}</p>
    <UButton variant="soft" :loading="busy" @click="generate">{{
      token ? 'Replace token' : 'Create / replace token'
    }}</UButton><template v-if="token"
      ><UFormField
        label="Copy this token now"
        help="It is shown only once. Store it in your MCP client's secret configuration."
        ><UInput :model-value="token" readonly class="w-full" /></UFormField
      ><UButton icon="i-lucide-copy" variant="ghost" @click="copy">{{
        copied ? 'Copied' : 'Copy token'
      }}</UButton></template
    ><UAlert v-if="error" color="error" :description="error" />
  </section>
</template>
