<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'
const route = useRoute()
const { data: defaults } = await useFetch('/api/auth/options')
const server = ref(defaults.value?.server || '')
const email = ref('')
const password = ref('')
const remember = ref(false)
const pending = ref(false)
const error = ref('')
async function login() {
  pending.value = true
  error.value = ''
  try {
    await $fetch('/api/auth/login', {
      method: 'POST',
      body: { server: server.value, email: email.value, password: password.value, remember: remember.value },
    })
    password.value = ''
    await refreshNuxtData('auth-session')
    const next = typeof route.query.next === 'string' ? route.query.next : '/'
    await navigateTo(next.startsWith('/') && !next.startsWith('//') ? next : '/')
  } catch (e: unknown) {
    error.value = requestErrorMessage(e, 'Could not sign in. Please try again.')
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <main class="login-page">
    <div class="login-theme"><UColorModeButton /></div>
    <form class="login-form" @submit.prevent="login">
      <div class="brand"><UIcon name="i-lucide-mail" /> Postroom</div>
      <h1>Welcome back.</h1>
      <p class="muted">Sign in with your mail account.</p>
      <UFormField
        label="Mail server"
        name="server"
        help="IMAP hostname, optionally with a port. Use imap:// for STARTTLS."
        ><UInput
          v-model="server"
          placeholder="mail.example.com"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          size="xl"
          class="w-full"
          required
      /></UFormField>
      <UFormField label="Email" name="email"
        ><UInput
          v-model="email"
          type="email"
          autocomplete="username"
          placeholder="you@example.com"
          size="xl"
          class="w-full"
          required
      /></UFormField>
      <UFormField label="Password" name="password"
        ><UInput
          v-model="password"
          type="password"
          autocomplete="current-password"
          size="xl"
          class="w-full"
          required
      /></UFormField>
      <UCheckbox v-model="remember" label="Remember this browser for 30 days" />
      <UAlert v-if="error" color="error" variant="soft" :description="error" />
      <UButton type="submit" size="xl" block :loading="pending"
        >Sign in <UIcon name="i-lucide-arrow-right"
      /></UButton>
      <p class="login-note">Your credentials are verified directly with the mail server.</p>
    </form>
  </main>
</template>
