<script setup lang="ts">
import {
  browserSupportsWebAuthn,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
} from '@simplewebauthn/browser'
import { useAccountQuery } from '../composables/useAccountQuery'
import { requestErrorMessage } from '~/utils/request-error'
import { formatDateTime } from '~/utils/dates'
import { describeUserAgent } from '~/utils/user-agent'
import { relativeTime } from '~/utils/background-jobs'

type Profile = {
  id: string
  email: string
  name: string
  role: 'admin' | 'user'
  hasPassword: boolean
  passwordChangedAt: number | null
  totp: { enabled: boolean; enabledAt: number | null; recoveryCodesLeft: number }
  passkeys: { id: string; name: string; synced: boolean; createdAt: number; lastUsedAt: number | null }[]
}

/** Which page of the User settings this renders. */
withDefaults(defineProps<{ part?: 'profile' | 'security' | 'sessions' }>(), {
  part: 'profile',
})
const emit = defineEmits<{ signOut: [] }>()
const profileQuery = useAccountQuery('account', request => request<Profile>('/api/account'), 0)
const { data: profile, refetch } = profileQuery
// Loaded before rendering, so the server sends the form already filled in.
await profileQuery.refresh()
const toast = useToast()
const busy = ref('')
const error = ref('')
async function act(name: string, work: () => Promise<unknown>, fallback: string) {
  busy.value = name
  error.value = ''
  try {
    await work()
    await refetch()
  } catch (e) {
    error.value = requestErrorMessage(e, fallback)
  } finally {
    busy.value = ''
  }
}

// Profile
const name = ref('')
watch(profile, value => (name.value = value?.name || ''), { immediate: true })
const saveName = () =>
  act(
    'name',
    async () => {
      await $fetch('/api/account', { method: 'PATCH', body: { name: name.value } })
      toast.add({ title: 'Name saved' })
    },
    'Could not save your name.',
  )

// Email
const emailChange = reactive({ open: false, email: '', password: '' })
const saveEmail = () =>
  act(
    'email',
    async () => {
      await $fetch('/api/account/email', {
        method: 'PUT',
        body: { email: emailChange.email, password: emailChange.password },
      })
      Object.assign(emailChange, { open: false, email: '', password: '' })
      await refreshNuxtData('auth-session')
      toast.add({ title: 'Email changed', description: 'Sign in with the new address from now on.' })
    },
    'Could not change your email.',
  )

// Sessions
type Session = {
  id: string
  current: boolean
  userAgent: string
  createdAt: number | null
  lastSeenAt: number | null
  expiresAt: number
  remembered: boolean
}
const sessionsQuery = useAccountQuery(
  'account-sessions',
  request => request<Session[]>('/api/account/sessions'),
  0,
)
const sessions = sessionsQuery.data
const clock = ref(Date.now())
const endSession = (id: string) =>
  act(
    `session:${id}`,
    async () => {
      await $fetch(`/api/account/sessions/${id}`, { method: 'DELETE' })
      await sessionsQuery.refetch()
    },
    'Could not sign out that session.',
  )
const endOthers = () =>
  act(
    'sessions',
    async () => {
      const { ended } = await $fetch<{ ended: number }>('/api/account/sessions/others', { method: 'POST' })
      await sessionsQuery.refetch()
      toast.add({ title: ended === 1 ? 'Signed out 1 other session' : `Signed out ${ended} other sessions` })
    },
    'Could not sign out the other sessions.',
  )

// Password
const passwords = reactive({ current: '', next: '', confirm: '' })
const passwordMismatch = computed(() => !!passwords.confirm && passwords.next !== passwords.confirm)
const savePassword = () =>
  act(
    'password',
    async () => {
      const first = !profile.value?.hasPassword
      await $fetch('/api/account/password', {
        method: 'PUT',
        body: { current: passwords.current || undefined, password: passwords.next },
      })
      Object.assign(passwords, { current: '', next: '', confirm: '' })
      await refreshNuxtData('auth-session')
      toast.add({
        title: first ? 'Password set' : 'Password changed',
        description: 'Other browsers were signed out.',
      })
    },
    'Could not save the password.',
  )

// Authenticator app
const setup = ref<{ secret: string; qr: string; uri: string } | null>(null)
const setupCode = ref('')
const recoveryCodes = ref<string[]>([])
const confirm = reactive({ open: '' as '' | 'disable' | 'codes', password: '', code: '' })
const beginTotp = () =>
  act(
    'totp',
    async () => {
      setup.value = await $fetch('/api/account/totp/setup', { method: 'POST' })
      setupCode.value = ''
    },
    'Could not start setup.',
  )
const enableTotp = () =>
  act(
    'totp',
    async () => {
      const result = await $fetch<{ recoveryCodes: string[] }>('/api/account/totp/enable', {
        method: 'POST',
        body: { code: setupCode.value },
      })
      setup.value = null
      recoveryCodes.value = result.recoveryCodes
    },
    'That code did not match.',
  )
const confirmed = () =>
  act(
    'confirm',
    async () => {
      const body = { password: confirm.password || undefined, code: confirm.code || undefined }
      if (confirm.open === 'disable') {
        await $fetch('/api/account/totp/disable', { method: 'POST', body })
        toast.add({ title: 'Two-step sign-in turned off' })
      } else {
        const result = await $fetch<{ recoveryCodes: string[] }>('/api/account/recovery-codes', {
          method: 'POST',
          body,
        })
        recoveryCodes.value = result.recoveryCodes
      }
      Object.assign(confirm, { open: '', password: '', code: '' })
    },
    'Could not confirm it is you.',
  )
function downloadCodes() {
  const blob = new Blob(
    [`Postroom recovery codes for ${profile.value?.email}\n\n${recoveryCodes.value.join('\n')}\n`],
    {
      type: 'text/plain',
    },
  )
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'postroom-recovery-codes.txt'
  link.click()
  URL.revokeObjectURL(link.href)
}

// Passkeys
// Nearly every browser supports passkeys; assume so for the first paint and correct it after mount.
const passkeysSupported = ref(true)
onMounted(() => (passkeysSupported.value = browserSupportsWebAuthn()))
const passkeyName = ref('')
const addPasskey = () =>
  act(
    'passkey',
    async () => {
      const { challengeId, options } = await $fetch<{
        challengeId: string
        options: PublicKeyCredentialCreationOptionsJSON
      }>('/api/account/passkeys/options', { method: 'POST' })
      let response
      try {
        response = await startRegistration({ optionsJSON: options })
      } catch {
        throw new Error('Passkey setup was cancelled.')
      }
      await $fetch('/api/account/passkeys', {
        method: 'POST',
        body: { challengeId, response, name: passkeyName.value || defaultPasskeyName() },
      })
      passkeyName.value = ''
      toast.add({ title: 'Passkey added' })
    },
    'Could not add the passkey.',
  )
function defaultPasskeyName() {
  const agent = navigator.userAgent
  const platform = /iPhone|iPad/.test(agent)
    ? 'iPhone'
    : /Mac/.test(agent)
      ? 'Mac'
      : /Android/.test(agent)
        ? 'Android'
        : /Windows/.test(agent)
          ? 'Windows'
          : 'This device'
  return `${platform} passkey`
}
const renaming = reactive({ id: '', name: '' })
const renamePasskey = () =>
  act(
    'rename',
    async () => {
      await $fetch(`/api/account/passkeys/${encodeURIComponent(renaming.id)}`, {
        method: 'PATCH',
        body: { name: renaming.name },
      })
      renaming.id = ''
    },
    'Could not rename the passkey.',
  )
const removePasskey = (id: string) =>
  act(
    `remove:${id}`,
    async () => await $fetch(`/api/account/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    'Could not remove the passkey.',
  )
</script>

<template>
  <div class="settings-stack account-settings">
    <UAlert v-if="error" color="error" variant="soft" :description="error" />

    <section v-if="part === 'profile'" class="setting-group settings-form" aria-labelledby="account-profile">
      <h3 id="account-profile" class="setting-group-title">Profile</h3>
      <dl class="setting-facts">
        <dt>Email</dt>
        <dd>
          {{ profile?.email }}
          <UButton
            v-if="profile?.hasPassword && !emailChange.open"
            size="xs"
            variant="link"
            color="neutral"
            @click="Object.assign(emailChange, { open: true, email: profile.email, password: '' })"
            >Change</UButton
          >
        </dd>
        <dt>Role</dt>
        <dd>
          <UBadge :color="profile?.role === 'admin' ? 'primary' : 'neutral'" variant="subtle">{{
            profile?.role === 'admin' ? 'Administrator' : 'Member'
          }}</UBadge>
        </dd>
      </dl>
      <form v-if="emailChange.open" class="settings-form account-email" @submit.prevent="saveEmail">
        <div class="account-inline">
          <UFormField label="New email" class="grow"
            ><UInput v-model="emailChange.email" type="email" autocomplete="email" class="w-full" required
          /></UFormField>
          <UFormField label="Your password" class="grow"
            ><UInput
              v-model="emailChange.password"
              type="password"
              autocomplete="current-password"
              class="w-full"
              required
          /></UFormField>
        </div>
        <p class="settings-note muted">
          This is the email you sign in with. Your mailbox and the address mail is sent from stay the same.
        </p>
        <div class="settings-actions">
          <UButton type="submit" :loading="busy === 'email'">Change email</UButton>
          <UButton variant="ghost" color="neutral" @click="emailChange.open = false">Cancel</UButton>
        </div>
      </form>
      <form class="account-inline" @submit.prevent="saveName">
        <UFormField label="Name" class="grow"
          ><UInput v-model="name" maxlength="120" autocomplete="name" class="w-full"
        /></UFormField>
        <UButton type="submit" variant="soft" :loading="busy === 'name'" :disabled="name === profile?.name"
          >Save</UButton
        >
      </form>
    </section>

    <section
      v-if="part === 'security'"
      class="setting-group settings-form"
      aria-labelledby="account-password"
    >
      <h3 id="account-password" class="setting-group-title">Password</h3>
      <UAlert
        v-if="profile && !profile.hasPassword"
        color="warning"
        variant="soft"
        icon="i-lucide-key-round"
        title="Set a password"
        description="You signed in through your mailbox. Postroom now has its own sign-in: once you set a password, signing in with the mailbox stops for this account."
      />
      <p v-else-if="profile?.passwordChangedAt" class="settings-note muted">
        Last changed {{ formatDateTime(new Date(profile.passwordChangedAt).toISOString()) }}.
      </p>
      <form class="settings-form" @submit.prevent="savePassword">
        <UFormField v-if="profile?.hasPassword" label="Current password"
          ><UInput
            v-model="passwords.current"
            type="password"
            autocomplete="current-password"
            class="w-full"
            required
        /></UFormField>
        <UFormField label="New password" help="At least 10 characters. A passphrase works well."
          ><UInput
            v-model="passwords.next"
            type="password"
            autocomplete="new-password"
            minlength="10"
            class="w-full"
            required
        /></UFormField>
        <UFormField
          label="Repeat new password"
          :error="passwordMismatch ? 'The passwords differ.' : undefined"
          ><UInput
            v-model="passwords.confirm"
            type="password"
            autocomplete="new-password"
            class="w-full"
            required
        /></UFormField>
        <div class="settings-actions">
          <UButton
            type="submit"
            :loading="busy === 'password'"
            :disabled="!passwords.next || passwords.next !== passwords.confirm"
            >{{ profile?.hasPassword ? 'Change password' : 'Set password' }}</UButton
          >
        </div>
      </form>
    </section>

    <section v-if="part === 'security'" class="setting-group" aria-labelledby="account-totp">
      <h3 id="account-totp" class="setting-group-title">Two-step sign-in</h3>
      <div v-if="recoveryCodes.length" class="recovery-codes">
        <UAlert
          color="warning"
          variant="soft"
          icon="i-lucide-life-buoy"
          title="Save your recovery codes"
          description="Each code signs you in once if your phone is unavailable. They are shown only now."
        />
        <ol>
          <li v-for="item in recoveryCodes" :key="item">
            <code>{{ item }}</code>
          </li>
        </ol>
        <div class="settings-actions">
          <UButton variant="soft" icon="i-lucide-download" @click="downloadCodes">Download</UButton>
          <UButton variant="ghost" color="neutral" @click="recoveryCodes = []">I saved them</UButton>
        </div>
      </div>
      <template v-else-if="setup">
        <p class="settings-note">
          Scan this with an authenticator app (1Password, Bitwarden, Google Authenticator, Aegis…), then enter
          the code it shows.
        </p>
        <div class="totp-setup">
          <!-- eslint-disable-next-line vue/no-v-html -- server-rendered SVG from our own QR encoder -->
          <div class="totp-qr" role="img" aria-label="QR code for your authenticator app" v-html="setup.qr" />
          <form class="settings-form" @submit.prevent="enableTotp">
            <UFormField label="Or enter this key"
              ><code class="totp-secret">{{ setup.secret.match(/.{1,4}/g)?.join(' ') }}</code></UFormField
            >
            <UFormField label="Code from the app"
              ><UInput
                v-model="setupCode"
                autocomplete="one-time-code"
                inputmode="numeric"
                placeholder="123456"
                required
            /></UFormField>
            <div class="settings-actions">
              <UButton type="submit" :loading="busy === 'totp'">Turn on</UButton>
              <UButton variant="ghost" color="neutral" @click="setup = null">Cancel</UButton>
            </div>
          </form>
        </div>
      </template>
      <div v-else class="setting-row">
        <div class="setting-copy">
          <strong>Authenticator app</strong>
          <span v-if="profile?.totp.enabled"
            >On since {{ formatDateTime(new Date(profile.totp.enabledAt!).toISOString()) }} ·
            {{ profile.totp.recoveryCodesLeft }} recovery codes left</span
          >
          <span v-else-if="profile?.hasPassword"
            >After your password, ask for a code from your phone. Passkeys skip this step.</span
          >
          <span v-else>Set a password first.</span>
        </div>
        <div v-if="profile?.totp.enabled" class="settings-actions">
          <UButton variant="soft" color="neutral" @click="confirm.open = 'codes'">New recovery codes</UButton>
          <UButton variant="soft" color="error" @click="confirm.open = 'disable'">Turn off</UButton>
        </div>
        <UButton
          v-else
          variant="soft"
          :disabled="!profile?.hasPassword"
          :loading="busy === 'totp'"
          @click="beginTotp"
          >Set up</UButton
        >
      </div>
      <form v-if="confirm.open" class="settings-form account-confirm" @submit.prevent="confirmed">
        <p class="settings-note">
          {{
            confirm.open === 'disable'
              ? 'Confirm to turn off two-step sign-in.'
              : 'Confirm to replace your recovery codes. The old ones stop working.'
          }}
        </p>
        <div class="account-inline">
          <UFormField label="Password" class="grow"
            ><UInput
              v-model="confirm.password"
              type="password"
              autocomplete="current-password"
              class="w-full"
          /></UFormField>
          <UFormField label="or a code" class="grow"
            ><UInput v-model="confirm.code" autocomplete="one-time-code" class="w-full"
          /></UFormField>
        </div>
        <div class="settings-actions">
          <UButton
            type="submit"
            :color="confirm.open === 'disable' ? 'error' : 'primary'"
            :loading="busy === 'confirm'"
            :disabled="!confirm.password && !confirm.code"
            >Confirm</UButton
          >
          <UButton variant="ghost" color="neutral" @click="confirm.open = ''">Cancel</UButton>
        </div>
      </form>
    </section>

    <section v-if="part === 'security'" class="setting-group" aria-labelledby="account-passkeys">
      <h3 id="account-passkeys" class="setting-group-title">Passkeys</h3>
      <p class="settings-note muted">
        Sign in with Face ID, Touch ID, Windows Hello or a security key, without typing a password or a code.
      </p>
      <ul v-if="profile?.passkeys.length" class="passkey-list">
        <li v-for="key in profile.passkeys" :key="key.id">
          <UIcon name="i-lucide-fingerprint" />
          <form v-if="renaming.id === key.id" class="account-inline grow" @submit.prevent="renamePasskey">
            <UInput v-model="renaming.name" maxlength="80" class="grow" autofocus />
            <UButton type="submit" size="sm" :loading="busy === 'rename'">Save</UButton>
            <UButton size="sm" variant="ghost" color="neutral" @click="renaming.id = ''">Cancel</UButton>
          </form>
          <template v-else>
            <div class="passkey-copy">
              <strong>{{ key.name }}</strong>
              <span
                >{{ key.synced ? 'Synced passkey' : 'This device only' }} · added
                {{ formatDateTime(new Date(key.createdAt).toISOString())
                }}<template v-if="key.lastUsedAt">
                  · last used {{ formatDateTime(new Date(key.lastUsedAt).toISOString()) }}</template
                ></span
              >
            </div>
            <UButton
              size="sm"
              variant="ghost"
              color="neutral"
              icon="i-lucide-pencil"
              :aria-label="`Rename ${key.name}`"
              @click="Object.assign(renaming, { id: key.id, name: key.name })"
            />
            <UButton
              size="sm"
              variant="ghost"
              color="error"
              icon="i-lucide-trash-2"
              :aria-label="`Remove ${key.name}`"
              :loading="busy === `remove:${key.id}`"
              @click="removePasskey(key.id)"
            />
          </template>
        </li>
      </ul>
      <form class="account-inline" @submit.prevent="addPasskey">
        <UFormField label="Name (optional)" class="grow"
          ><UInput v-model="passkeyName" maxlength="80" placeholder="e.g. MacBook" class="w-full"
        /></UFormField>
        <UButton
          type="submit"
          icon="i-lucide-plus"
          variant="soft"
          :loading="busy === 'passkey'"
          :disabled="!passkeysSupported"
          >Add a passkey</UButton
        >
      </form>
      <p v-if="!passkeysSupported" class="settings-note muted">This browser does not support passkeys.</p>
    </section>

    <section v-if="part === 'sessions'" class="setting-group" aria-labelledby="account-sessions">
      <h3 id="account-sessions" class="setting-group-title">Signed-in browsers</h3>
      <ul class="session-list">
        <li v-for="item in sessions" :key="item.id">
          <UIcon :name="describeUserAgent(item.userAgent).icon" />
          <div class="passkey-copy">
            <strong
              >{{ describeUserAgent(item.userAgent).label
              }}<UBadge v-if="item.current" size="sm" variant="subtle" class="session-current"
                >This browser</UBadge
              ></strong
            >
            <span
              ><template v-if="item.lastSeenAt">Active {{ relativeTime(item.lastSeenAt, clock) }}</template
              ><template v-else>Activity not recorded</template
              ><template v-if="item.createdAt">
                · signed in {{ relativeTime(item.createdAt, clock) }}</template
              >
              · {{ item.remembered ? 'remembered' : 'expires' }}
              {{ relativeTime(item.expiresAt, clock) }}</span
            >
          </div>
          <UButton
            v-if="!item.current"
            size="sm"
            variant="ghost"
            color="neutral"
            :loading="busy === `session:${item.id}`"
            @click="endSession(item.id)"
            >Sign out</UButton
          >
        </li>
      </ul>
      <UButton
        v-if="(sessions?.length || 0) > 1"
        variant="soft"
        color="neutral"
        icon="i-lucide-log-out"
        :loading="busy === 'sessions'"
        @click="endOthers"
        >Sign out everywhere else</UButton
      >
    </section>
    <section v-if="part === 'sessions'" class="setting-group" aria-labelledby="account-this-browser">
      <h3 id="account-this-browser" class="setting-group-title">This browser</h3>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>{{ profile?.email }}</strong>
          <span>Signed in to Postroom on this browser.</span>
        </div>
        <UButton variant="soft" color="neutral" icon="i-lucide-log-out" @click="emit('signOut')"
          >Sign out</UButton
        >
      </div>
    </section>
  </div>
</template>

<style scoped>
.account-inline {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-end;
}

.grow {
  flex: 1 1 200px;
}

.totp-setup {
  display: flex;
  flex-wrap: wrap;
  gap: 20px;
  align-items: flex-start;
  margin-top: 12px;
}

.totp-qr {
  flex-shrink: 0;
  width: 168px;
  padding: 8px;
  background: #fff;
  border-radius: 12px;
}

.totp-qr :deep(svg) {
  display: block;
  width: 100%;
  height: auto;
}

.totp-secret {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 13px;
  word-break: break-all;
}

.recovery-codes {
  display: grid;
  gap: 12px;
}

.recovery-codes ol {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 6px 16px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.recovery-codes code {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 14px;
}

.account-confirm {
  margin-top: 12px;
}

.account-email {
  margin-bottom: 12px;
}

.session-list {
  display: grid;
  padding: 0;
  margin: 8px 0 12px;
  list-style: none;
}

.session-list li {
  display: flex;
  gap: 10px;
  align-items: center;
  min-height: 52px;
  border-top: 1px solid var(--line);
}

.session-list li:first-child {
  border-top: 0;
}

.session-list > li > .iconify {
  flex-shrink: 0;
  color: var(--muted);
}

.session-current {
  margin-left: 8px;
}

.passkey-list {
  display: grid;
  padding: 0;
  margin: 8px 0 12px;
  list-style: none;
}

.passkey-list li {
  display: flex;
  gap: 10px;
  align-items: center;
  min-height: 52px;
  border-top: 1px solid var(--line);
}

.passkey-list li:first-child {
  border-top: 0;
}

.passkey-list > li > .iconify {
  flex-shrink: 0;
  color: var(--accent);
}

.passkey-copy {
  display: grid;
  flex: 1;
  min-width: 0;
}

.passkey-copy span {
  font-size: 12px;
  color: var(--muted);
}
</style>
