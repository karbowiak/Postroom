<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'

/** Connects the first mailbox; later accounts are added in Settings → Mail. */
const emit = defineEmits<{ connected: [] }>()
const { data: defaults } = await useFetch<{ server: string }>('/api/auth/options')
const mailbox = ref({
  server: defaults.value?.server || '',
  user: '',
  password: '',
})
const busy = ref(false)
const error = ref('')
const toast = useToast()
async function connect() {
  busy.value = true
  error.value = ''
  try {
    await $fetch('/api/account/mail', { method: 'PUT', body: mailbox.value })
    mailbox.value.password = ''
    await refreshNuxtData('auth-session')
    toast.add({ title: 'Mailbox connected', description: 'Your mail is being indexed now.' })
    emit('connected')
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not connect the mailbox.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <form class="settings-form" @submit.prevent="connect">
    <UFormField label="Mail server" help="IMAP hostname, optionally with a port. Use imap:// for STARTTLS."
      ><UInput
        v-model="mailbox.server"
        placeholder="mail.example.com"
        autocomplete="off"
        autocapitalize="none"
        spellcheck="false"
        class="w-full"
        required
    /></UFormField>
    <UFormField label="Mail login"
      ><UInput
        v-model="mailbox.user"
        autocomplete="off"
        placeholder="you@example.com"
        class="w-full"
        required
    /></UFormField>
    <UFormField label="Mail password"
      ><UInput v-model="mailbox.password" type="password" autocomplete="off" class="w-full" required
    /></UFormField>
    <p class="settings-note muted">
      The login is verified with your mail server, then encrypted for background sync.
    </p>
    <UAlert v-if="error" color="error" variant="soft" :description="error" />
    <div class="settings-actions">
      <UButton type="submit" icon="i-lucide-plug" :loading="busy">Connect mailbox</UButton>
    </div>
  </form>
</template>
