<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'
import type { ConnectionSecurity } from '../../shared/connections'
type MailAccountSummary = {
  id: number
  label: string
  email: string
  host: string
  port: number
  security: ConnectionSecurity
  user: string
  smtp: {
    host: string
    port: number
    security: ConnectionSecurity
    user: string
    useMailCredentials: boolean
    hasPassword: boolean
  }
}
const emit = defineEmits<{ changed: [] }>()
const { data, refresh } = await useFetch<{ accounts: MailAccountSummary[] }>('/api/settings/mail/accounts')
const accounts = computed(() => data.value?.accounts || [])
/** The account being edited, 'new' while adding one, or null. */
const editing = ref<MailAccountSummary | 'new' | null>(null)
const removing = ref<MailAccountSummary | null>(null)
const busy = ref('')
const error = ref('')
const notice = ref('')
const draft = reactive({ label: '', email: '', server: '', user: '', password: '' })
/** Sending goes through the account's own login unless it needs a separate one. */
const outgoing = reactive({
  host: '',
  port: 465,
  security: 'tls' as ConnectionSecurity,
  separateLogin: false,
  user: '',
  password: '',
})
const name = (account: MailAccountSummary) => account.label || account.email || account.user
const serverOf = (account: MailAccountSummary) =>
  `${account.security === 'starttls' ? 'imap://' : ''}${account.host}:${account.port}`
function open(account: MailAccountSummary | 'new') {
  editing.value = account
  removing.value = null
  error.value = notice.value = ''
  const smtp = account === 'new' ? null : account.smtp
  Object.assign(outgoing, {
    host: smtp?.host || '',
    port: smtp?.port || 465,
    security: smtp?.security || 'tls',
    separateLogin: smtp ? !smtp.useMailCredentials : false,
    user: smtp && !smtp.useMailCredentials ? smtp.user : '',
    password: '',
  })
  Object.assign(
    draft,
    account === 'new'
      ? { label: '', email: '', server: '', user: '', password: '' }
      : {
          label: account.label,
          email: account.email,
          server: serverOf(account),
          user: account.user,
          password: '',
        },
  )
}
async function save() {
  busy.value = 'save'
  error.value = ''
  // A new account without an outgoing server sends through its IMAP host.
  const smtp = outgoing.host
    ? {
        host: outgoing.host,
        port: outgoing.port,
        security: outgoing.security,
        useMailCredentials: !outgoing.separateLogin,
        user: outgoing.separateLogin ? outgoing.user : '',
        password: outgoing.separateLogin ? outgoing.password || undefined : undefined,
      }
    : undefined
  const body = { ...draft, password: draft.password || undefined, smtp }
  try {
    if (editing.value === 'new') {
      await $fetch('/api/settings/mail/accounts', { method: 'POST', body })
    } else if (editing.value) {
      await $fetch(`/api/settings/mail/accounts/${editing.value.id}`, { method: 'PUT', body })
    }
    editing.value = null
    await refresh()
    emit('changed')
  } catch (caught) {
    error.value = requestErrorMessage(caught, 'Could not save this mail account.')
  } finally {
    busy.value = ''
  }
}
const keepsSmtpPassword = computed(
  () =>
    !!editing.value &&
    editing.value !== 'new' &&
    editing.value.smtp.hasPassword &&
    !editing.value.smtp.useMailCredentials,
)
async function testSending(account: MailAccountSummary) {
  busy.value = 'test'
  error.value = notice.value = ''
  try {
    await $fetch('/api/settings/smtp/test', { method: 'POST', query: { mailAccountId: account.id } })
    notice.value = 'Outgoing login and TLS verified. No email was sent.'
  } catch (caught) {
    error.value = requestErrorMessage(caught, 'The outgoing server did not accept this login.')
  } finally {
    busy.value = ''
  }
}
async function remove() {
  if (!removing.value) return
  busy.value = 'remove'
  try {
    await $fetch(`/api/settings/mail/accounts/${removing.value.id}`, { method: 'DELETE' })
    removing.value = null
    await refresh()
    emit('changed')
  } catch (caught) {
    error.value = requestErrorMessage(caught, 'Could not remove this mail account.')
  } finally {
    busy.value = ''
  }
}
</script>
<template>
  <div class="mail-accounts">
    <ul class="mail-account-list">
      <li v-for="account in accounts" :key="account.id" class="mail-account-row">
        <span class="mail-account-icon"><UIcon name="i-lucide-mail" /></span>
        <div class="mail-account-copy">
          <strong>{{ name(account) }}</strong>
          <span>{{ account.user }} · {{ account.host }}:{{ account.port }}</span>
        </div>
        <div class="mail-account-actions">
          <UButton size="sm" variant="ghost" color="neutral" @click="open(account)">Edit</UButton>
          <UButton
            size="sm"
            variant="ghost"
            color="error"
            icon="i-lucide-trash-2"
            :aria-label="`Remove ${name(account)}`"
            @click="removing = account"
          />
        </div>
        <div v-if="removing?.id === account.id" class="mail-account-confirm">
          <p>
            Remove <strong>{{ name(account) }}</strong
            >? Its folders and the mail Postroom stored for it disappear from Postroom. Nothing on the server
            changes, and you can connect it again later.
          </p>
          <div class="settings-actions">
            <UButton color="error" :loading="busy === 'remove'" @click="remove">Remove account</UButton>
            <UButton variant="ghost" color="neutral" @click="removing = null">Cancel</UButton>
          </div>
        </div>
      </li>
    </ul>

    <form v-if="editing" class="mail-account-form settings-form" @submit.prevent="save">
      <strong>{{ editing === 'new' ? 'Add a mail account' : `Edit ${name(editing)}` }}</strong>
      <div class="settings-form-grid">
        <UFormField label="Name" help="How it appears in the sidebar, e.g. Work."
          ><UInput v-model="draft.label" maxlength="100" class="w-full"
        /></UFormField>
        <UFormField label="Email address" help="The address you send from."
          ><UInput v-model="draft.email" type="email" autocomplete="email" class="w-full"
        /></UFormField>
      </div>
      <UFormField
        label="IMAP server"
        help="A hostname, optionally with a port. Use imap:// for STARTTLS on port 143."
        ><UInput v-model="draft.server" required placeholder="imap.example.com" class="w-full"
      /></UFormField>
      <div class="settings-form-grid">
        <UFormField label="Username"
          ><UInput v-model="draft.user" autocomplete="username" required class="w-full"
        /></UFormField>
        <UFormField
          label="Password or app password"
          :help="editing === 'new' ? undefined : 'Leave blank to keep the saved password.'"
          ><UInput
            v-model="draft.password"
            type="password"
            autocomplete="new-password"
            :required="editing === 'new'"
            class="w-full"
        /></UFormField>
      </div>
      <strong class="mail-account-subhead">Outgoing mail</strong>
      <div class="settings-form-grid">
        <UFormField
          label="SMTP server"
          :help="editing === 'new' ? 'Leave blank to send through the IMAP server.' : undefined"
          ><UInput
            v-model="outgoing.host"
            :required="editing !== 'new'"
            autocomplete="off"
            placeholder="smtp.example.com"
            class="w-full"
        /></UFormField>
        <UFormField label="Port"
          ><UInput v-model.number="outgoing.port" type="number" :min="1" :max="65535" class="w-full"
        /></UFormField>
      </div>
      <UFormField label="Security"
        ><USelect
          v-model="outgoing.security"
          :items="[
            { label: 'TLS (usually port 465)', value: 'tls' },
            { label: 'STARTTLS (usually port 587)', value: 'starttls' },
          ]"
          class="w-full"
      /></UFormField>
      <USwitch v-model="outgoing.separateLogin" label="Use a different login for sending" />
      <div v-if="outgoing.separateLogin" class="settings-form-grid">
        <UFormField label="SMTP username"
          ><UInput v-model="outgoing.user" required autocomplete="username" class="w-full"
        /></UFormField>
        <UFormField
          label="SMTP password"
          :help="keepsSmtpPassword ? 'Leave blank to keep the saved password.' : undefined"
          ><UInput v-model="outgoing.password" type="password" autocomplete="new-password" class="w-full"
        /></UFormField>
      </div>
      <p class="settings-note muted">
        Postroom checks the incoming login with the server before saving. All connections require verified
        TLS, and passwords are encrypted for your account.
      </p>
      <UAlert v-if="error" color="error" variant="soft" :description="error" />
      <p v-if="notice" role="status" class="muted">{{ notice }}</p>
      <div class="settings-actions">
        <UButton type="submit" :loading="busy === 'save'" :disabled="!!busy">{{
          editing === 'new' ? 'Connect' : 'Save account'
        }}</UButton>
        <UButton
          v-if="editing !== 'new'"
          variant="outline"
          color="neutral"
          :loading="busy === 'test'"
          :disabled="!!busy"
          @click="testSending(editing)"
          >Test sending</UButton
        >
        <UButton variant="ghost" color="neutral" @click="editing = null">Cancel</UButton>
      </div>
    </form>
    <template v-else>
      <UAlert v-if="error" color="error" variant="soft" :description="error" />
      <UButton variant="outline" color="neutral" icon="i-lucide-plus" @click="open('new')"
        >Add a mail account</UButton
      >
    </template>
  </div>
</template>

<style scoped>
.mail-accounts {
  display: grid;
  gap: 12px;
  justify-items: start;
}

.mail-account-list {
  display: grid;
  gap: 8px;
  width: 100%;
  padding: 0;
  margin: 0;
  list-style: none;
}

.mail-account-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 12px;
  align-items: center;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.mail-account-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  color: var(--accent);
  background: color-mix(in oklab, var(--accent) 15%, transparent);
  border-radius: 9px;
}

.mail-account-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
  font-size: 13px;
}

.mail-account-copy > span {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.mail-account-actions {
  display: flex;
  gap: 2px;
}

.mail-account-confirm {
  grid-column: 1 / -1;
  padding-top: 10px;
  font-size: 13px;
  border-top: 1px solid var(--line);
}

.mail-account-subhead {
  margin-top: 6px;
  font-size: 13px;
}

.mail-account-form {
  display: grid;
  gap: 12px;
  width: 100%;
  padding: 14px;
  border: 1.5px solid color-mix(in oklab, var(--accent) 40%, var(--line));
  border-radius: var(--radius-card);
}
</style>
