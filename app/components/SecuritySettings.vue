<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import {
  browserSupportsWebAuthn,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
} from '@simplewebauthn/browser'
import { useAccountQuery } from '../composables/useAccountQuery'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { formatDateTime } from '~/utils/dates'
import type { AccountProfile } from '~/types/api'

const profileQuery = useAccountQuery('account', request => request<AccountProfile>('/api/account'), {
  staleTime: 0,
})
const { data: profile, refetch } = profileQuery
// Loaded before rendering, so the server sends the form already filled in.
await profileQuery.refresh()
const toast = useToast()
const { busy, error, act } = useSettingsAction(refetch)

// Password
const passwords = reactive({ current: '', next: '', confirm: '' })
const passwordMismatch = computed(() => !!passwords.confirm && passwords.next !== passwords.confirm)
const savePassword = () =>
  act(
    'password',
    async () => {
      await $fetch('/api/account/password', {
        method: 'PUT',
        body: { current: passwords.current || undefined, password: passwords.next },
      })
      Object.assign(passwords, { current: '', next: '', confirm: '' })
      await refreshNuxtData('auth-session')
      toast.add({
        title: 'Password changed',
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

    <SettingsGroup title="Password">
      <form @submit.prevent="savePassword">
        <SettingsRow
          title="Current password"
          :description="
            profile?.passwordChangedAt
              ? `Last changed ${formatDateTime(profile.passwordChangedAt)}.`
              : undefined
          "
        >
          <UInput
            v-model="passwords.current"
            type="password"
            autocomplete="current-password"
            aria-label="Current password"
            class="setting-field"
            required
          />
        </SettingsRow>
        <SettingsRow title="New password" description="At least 10 characters. A passphrase works well.">
          <UInput
            v-model="passwords.next"
            type="password"
            autocomplete="new-password"
            minlength="10"
            aria-label="New password"
            class="setting-field"
            required
          />
        </SettingsRow>
        <SettingsRow
          title="Repeat new password"
          :error="passwordMismatch ? 'The passwords differ.' : undefined"
        >
          <UInput
            v-model="passwords.confirm"
            type="password"
            autocomplete="new-password"
            aria-label="Repeat new password"
            class="setting-field"
            required
          />
        </SettingsRow>
        <div class="settings-actions setting-row-actions">
          <UButton
            type="submit"
            :loading="busy === 'password'"
            :disabled="!passwords.next || passwords.next !== passwords.confirm"
            >Change password</UButton
          >
        </div>
      </form>
    </SettingsGroup>

    <SettingsGroup :class="{ 'setting-group-padded': confirm.open }" title="Two-step sign-in">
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
      <SettingsRow v-else title="Authenticator app">
        <template #description>
          <span v-if="profile?.totp.enabled"
            >On since {{ formatDateTime(profile.totp.enabledAt!) }} ·
            {{ profile.totp.recoveryCodesLeft }} recovery codes left</span
          >
          <span v-else>After your password, ask for a code from your phone. Passkeys skip this step.</span>
        </template>
        <div v-if="profile?.totp.enabled" class="settings-actions">
          <UButton variant="soft" color="neutral" @click="confirm.open = 'codes'">New recovery codes</UButton>
          <UButton variant="soft" color="error" @click="confirm.open = 'disable'">Turn off</UButton>
        </div>
        <UButton v-else variant="soft" :loading="busy === 'totp'" @click="beginTotp">Set up</UButton>
      </SettingsRow>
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
    </SettingsGroup>

    <SettingsGroup class="setting-group-padded" title="Passkeys">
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
            <div class="account-list-copy">
              <strong>{{ key.name }}</strong>
              <span
                >{{ key.synced ? 'Synced passkey' : 'This device only' }} · added
                {{ formatDateTime(key.createdAt)
                }}<template v-if="key.lastUsedAt">
                  · last used {{ formatDateTime(key.lastUsedAt) }}</template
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
      <form @submit.prevent="addPasskey">
        <SettingsRow title="New passkey" description="Name it after the device, or leave it blank.">
          <div class="setting-inline-control">
            <UInput
              v-model="passkeyName"
              maxlength="80"
              placeholder="e.g. MacBook"
              aria-label="Passkey name (optional)"
              class="setting-field"
            />
            <UButton
              type="submit"
              icon="i-lucide-plus"
              variant="soft"
              :loading="busy === 'passkey'"
              :disabled="!passkeysSupported"
              >Add a passkey</UButton
            >
          </div>
        </SettingsRow>
      </form>
      <p v-if="!passkeysSupported" class="settings-note muted">This browser does not support passkeys.</p>
    </SettingsGroup>
  </div>
</template>

<style scoped>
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
  font-size: var(--text-small);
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
  font-size: var(--text-body);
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
</style>
