<script setup lang="ts">
import {
  browserSupportsWebAuthn,
  startAuthentication,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'
import { requestErrorMessage } from '~/utils/request-error'

/**
 * Sign-in, first-run setup, invites and open sign-up. Accounts created before passwords existed can
 * still sign in through their mailbox until they set a password.
 */
type Options = {
  setup: boolean
  signup: boolean
  mailLogin: boolean
  server: string
  port: number
  security: 'tls'
}
type Mode = 'signin' | 'second-factor' | 'register' | 'mail' | 'reset'

const route = useRoute()
const inviteToken = typeof route.query.invite === 'string' ? route.query.invite : ''
const resetToken = typeof route.query.reset === 'string' ? route.query.reset : ''
const { data: options } = await useFetch<Options>('/api/auth/options')
const { data: invite } = await useFetch<{ valid: boolean; email?: string | null; role?: string }>(
  '/api/auth/invite',
  { query: { token: inviteToken }, immediate: !!inviteToken },
)

const { data: reset } = await useFetch<{ valid: boolean; email?: string; clearsTwoStep?: boolean }>(
  '/api/auth/reset',
  { query: { token: resetToken }, immediate: !!resetToken },
)

const mode = ref<Mode>(resetToken ? 'reset' : options.value?.setup || inviteToken ? 'register' : 'signin')
const notice = ref('')
const confirmPassword = ref('')
const name = ref('')
const email = ref(invite.value?.email || reset.value?.email || '')
const password = ref('')
const code = ref('')
const server = ref(options.value?.server || '')
const remember = ref(false)
const pending = ref(false)
const error = ref('')
const challenge = ref('')
// Assume support for the first paint, so the passkey button doesn't pop in; corrected after mount.
const passkeys = ref(true)
onMounted(() => (passkeys.value = browserSupportsWebAuthn()))

const heading = computed(() => {
  if (mode.value === 'second-factor') return 'One more step.'
  if (mode.value === 'mail') return 'Sign in with your mailbox.'
  if (mode.value === 'reset') return 'Choose a new password.'
  if (mode.value === 'register') return options.value?.setup ? 'Welcome to Postroom.' : 'Create your account.'
  return 'Welcome back.'
})
const subtitle = computed(() => {
  if (mode.value === 'second-factor') return 'Enter the code from your authenticator app, or a recovery code.'
  if (mode.value === 'mail') return 'For accounts made before Postroom had passwords. You will set one next.'
  if (mode.value === 'reset') {
    if (!reset.value?.valid) return 'This reset link is no longer valid. Ask an administrator for a new one.'
    return reset.value.clearsTwoStep
      ? 'This also turns off two-step sign-in, so you can set it up again with a new phone.'
      : 'Every browser signed in to this account is signed out.'
  }
  if (mode.value === 'register') {
    if (options.value?.setup) return 'Create the first account. It administers this Postroom.'
    if (inviteToken && !invite.value?.valid) return 'This invite link is no longer valid. Ask for a new one.'
    return inviteToken ? 'You were invited. Choose how you sign in.' : 'Sign-up is open on this Postroom.'
  }
  return 'Sign in to your Postroom.'
})
const submitLabel = computed(
  () =>
    ({ register: 'Create account', 'second-factor': 'Verify', reset: 'Set password' })[
      mode.value as 'register'
    ] || 'Sign in',
)
const canRegister = computed(() => !!options.value?.setup || !!options.value?.signup || !!invite.value?.valid)

async function done() {
  password.value = code.value = ''
  await refreshNuxtData('auth-session')
  const next = typeof route.query.next === 'string' ? route.query.next : '/'
  await navigateTo(next.startsWith('/') && !next.startsWith('//') ? next : '/')
}
async function run(work: () => Promise<void>, fallback: string) {
  pending.value = true
  error.value = ''
  try {
    await work()
  } catch (e: unknown) {
    error.value = requestErrorMessage(e, fallback)
  } finally {
    pending.value = false
  }
}
const signIn = () =>
  run(async () => {
    const result = await $fetch<{ secondFactor?: string }>('/api/auth/login', {
      method: 'POST',
      body: { email: email.value, password: password.value, remember: remember.value },
    })
    if (result.secondFactor) {
      challenge.value = result.secondFactor
      password.value = ''
      mode.value = 'second-factor'
      return
    }
    await done()
  }, 'Could not sign in. Please try again.')
const verifyCode = () =>
  run(async () => {
    await $fetch('/api/auth/second-factor', {
      method: 'POST',
      body: { challenge: challenge.value, code: code.value },
    })
    await done()
  }, 'That code did not work.')
const register = () =>
  run(async () => {
    await $fetch('/api/auth/register', {
      method: 'POST',
      body: {
        name: name.value,
        email: email.value,
        password: password.value,
        invite: inviteToken || undefined,
        remember: remember.value,
      },
    })
    await done()
  }, 'Could not create the account.')
const resetPassword = () =>
  run(async () => {
    if (password.value !== confirmPassword.value) throw new Error('The passwords differ.')
    await $fetch('/api/auth/reset', { method: 'POST', body: { token: resetToken, password: password.value } })
    password.value = confirmPassword.value = ''
    notice.value = 'Password set. Sign in with it now.'
    mode.value = 'signin'
    await navigateTo({ path: '/login', query: {} }, { replace: true })
  }, 'Could not set the password.')
const mailSignIn = () =>
  run(async () => {
    await $fetch('/api/auth/mail-login', {
      method: 'POST',
      body: { server: server.value, email: email.value, password: password.value, remember: remember.value },
    })
    await done()
  }, 'Could not sign in. Please try again.')
const passkeySignIn = () =>
  run(async () => {
    const { challengeId, options: request } = await $fetch<{
      challengeId: string
      options: PublicKeyCredentialRequestOptionsJSON
    }>('/api/auth/passkey/options', { method: 'POST' })
    let response
    try {
      response = await startAuthentication({ optionsJSON: request })
    } catch {
      throw new Error('Passkey sign-in was cancelled.')
    }
    await $fetch('/api/auth/passkey/verify', {
      method: 'POST',
      body: { challengeId, response, remember: remember.value },
    })
    await done()
  }, 'Could not sign in with a passkey.')
function show(next: Mode) {
  mode.value = next
  error.value = ''
}
const submit = () =>
  ({ signin: signIn, 'second-factor': verifyCode, register, mail: mailSignIn, reset: resetPassword })[
    mode.value
  ]()
</script>

<template>
  <main class="login-page">
    <div class="login-theme"><UColorModeButton /></div>
    <form class="login-form" @submit.prevent="submit">
      <div class="brand">Postroom</div>
      <h1>{{ heading }}</h1>
      <p class="muted">{{ subtitle }}</p>

      <template v-if="mode === 'second-factor'">
        <UFormField label="Code" name="code"
          ><UInput
            v-model="code"
            autocomplete="one-time-code"
            inputmode="text"
            placeholder="123456"
            size="xl"
            class="w-full"
            autofocus
            required
        /></UFormField>
      </template>

      <template v-else>
        <UFormField v-if="mode === 'register'" label="Name" name="name"
          ><UInput v-model="name" autocomplete="name" size="xl" class="w-full"
        /></UFormField>
        <UFormField
          v-if="mode === 'mail'"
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
            autocomplete="username webauthn"
            placeholder="you@example.com"
            size="xl"
            class="w-full"
            :disabled="(mode === 'register' && !!invite?.email) || mode === 'reset'"
            required
        /></UFormField>
        <UFormField
          label="Password"
          name="password"
          :help="
            mode === 'register' || mode === 'reset'
              ? 'At least 10 characters. A passphrase works well.'
              : undefined
          "
          ><UInput
            v-model="password"
            type="password"
            :autocomplete="mode === 'register' || mode === 'reset' ? 'new-password' : 'current-password'"
            size="xl"
            class="w-full"
            required
        /></UFormField>
        <UFormField v-if="mode === 'reset'" label="Repeat new password" name="confirm"
          ><UInput
            v-model="confirmPassword"
            type="password"
            autocomplete="new-password"
            size="xl"
            class="w-full"
            required
        /></UFormField>
      </template>

      <UCheckbox v-if="mode !== 'reset'" v-model="remember" label="Remember this browser for 30 days" />
      <UAlert v-if="notice && !error" color="success" variant="soft" :description="notice" />
      <UAlert v-if="error" color="error" variant="soft" :description="error" />
      <p v-if="mode === 'signin' && error && options?.mailLogin" class="login-note">
        Used your mailbox to sign in before? Accounts without a Postroom password sign in with the mailbox
        once, then set a password in Settings → Security.
      </p>
      <UButton
        type="submit"
        size="xl"
        block
        :loading="pending"
        :disabled="(mode === 'register' && !canRegister) || (mode === 'reset' && !reset?.valid)"
        >{{ submitLabel }} <UIcon name="i-lucide-arrow-right"
      /></UButton>

      <div class="login-alternatives">
        <UButton
          v-if="mode === 'signin' && passkeys"
          variant="soft"
          color="neutral"
          size="lg"
          block
          icon="i-lucide-fingerprint"
          :disabled="pending"
          @click="passkeySignIn"
          >Sign in with a passkey</UButton
        >
        <p v-if="mode === 'signin'" class="login-note">
          Forgot your password? An administrator can send you a reset link.
        </p>
        <UButton
          v-if="mode === 'signin' && options?.signup"
          variant="link"
          color="neutral"
          @click="show('register')"
          >Create an account</UButton
        >
        <UButton
          v-if="mode === 'signin' && options?.mailLogin"
          variant="link"
          color="neutral"
          @click="show('mail')"
          >Sign in with your mailbox instead</UButton
        >
        <UButton
          v-if="mode !== 'signin' && !options?.setup"
          variant="link"
          color="neutral"
          @click="show('signin')"
          >Back to sign in</UButton
        >
      </div>
      <p v-if="mode === 'mail'" class="login-note">
        Your mail login is verified directly with the mail server.
      </p>
    </form>
  </main>
</template>

<style scoped>
.login-alternatives {
  display: grid;
  gap: 4px;
  justify-items: center;
  margin-top: -6px;
}

.login-alternatives > :first-child {
  margin-bottom: 6px;
}
</style>
