<script setup lang="ts">
import { useSettingsAction } from '~/composables/useSettingsAction'
import type { ConnectionSecurity } from '../../shared/connections'
import type { MailServiceSummary } from '../../shared/connected-accounts'
import { mailRoleLabels } from '../../shared/mail-folders'

/** Adds a mailbox (to a connected account, or as a new one) or edits one: servers, logins and folders. */
const props = defineProps<{
  account?: MailServiceSummary | null
  connectedAccountId?: number
  /** This mailbox's folders, for choosing its special folders. */
  folders?: { path: string; selectable?: number | boolean }[]
}>()
const emit = defineEmits<{ saved: []; cancel: [] }>()
const editing = computed(() => !!props.account)
const { busy, error, notice, act } = useSettingsAction()
const smtp = props.account?.smtp
const draft = reactive({
  label: props.account?.label || '',
  email: props.account?.email || '',
  server: props.account
    ? `${props.account.security === 'starttls' ? 'imap://' : ''}${props.account.host}:${props.account.port}`
    : '',
  user: props.account?.user || '',
  password: '',
})
const newLogin = computed(() => {
  const account = props.account
  if (!account || draft.user.trim() !== account.user) return true
  try {
    const server = new URL(draft.server.includes('://') ? draft.server : `imaps://${draft.server}`)
    const port = Number(server.port) || (server.protocol === 'imap:' ? 143 : 993)
    return (
      server.hostname
        .toLowerCase()
        .replace(/\.$/, '')
        .replace(/^\[|\]$/g, '') !== account.host || port !== account.port
    )
  } catch {
    return true
  }
})
/** Sending goes through the mailbox's own login unless it needs a separate one. */
const originalOutgoing = {
  host: smtp?.host || '',
  port: smtp?.port || 465,
  security: (smtp?.security || 'tls') as ConnectionSecurity,
  separateLogin: smtp ? !smtp.useMailCredentials : false,
  user: smtp && !smtp.useMailCredentials ? smtp.user : '',
  password: '',
}
const outgoing = reactive({ ...originalOutgoing })
const outgoingChanged = computed(() =>
  (Object.keys(originalOutgoing) as (keyof typeof originalOutgoing)[]).some(
    key => outgoing[key] !== originalOutgoing[key],
  ),
)
const keepsSmtpPassword = computed(() => !!smtp?.hasPassword && !smtp.useMailCredentials)

const roles = ['archive', 'trash', 'junk', 'sent', 'drafts'] as const
// Select items cannot use ''. A numeric value stays distinct from every folder path.
const automatic = 0
const folderChoice = reactive<Record<(typeof roles)[number], string | number>>(
  Object.fromEntries(roles.map(role => [role, props.account?.folders[role] || automatic])) as Record<
    (typeof roles)[number],
    string | number
  >,
)
const folderItems = computed(() => [
  { label: 'Detect from server', value: automatic },
  ...(props.folders || [])
    .filter(box => box.selectable !== false && box.selectable !== 0)
    .map(box => ({ label: box.path, value: box.path })),
])

function save() {
  // A new mailbox without an outgoing server sends through its IMAP host.
  const smtpBody =
    outgoing.host && (!editing.value || outgoingChanged.value)
      ? {
          host: outgoing.host,
          port: outgoing.port,
          security: outgoing.security,
          useMailCredentials: !outgoing.separateLogin,
          user: outgoing.separateLogin ? outgoing.user : '',
          password: outgoing.separateLogin ? outgoing.password || undefined : undefined,
        }
      : undefined
  const body = {
    ...draft,
    password: draft.password || undefined,
    smtp: smtpBody,
    folders: editing.value
      ? Object.fromEntries(
          roles.map(role => [role, folderChoice[role] === automatic ? '' : folderChoice[role]]),
        )
      : undefined,
    connectedAccountId: props.connectedAccountId,
  }
  return act(
    'save',
    async () => {
      await $fetch(
        props.account ? `/api/settings/mail/accounts/${props.account.id}` : '/api/settings/mail/accounts',
        { method: props.account ? 'PUT' : 'POST', body },
      )
      emit('saved')
    },
    'Could not save this mailbox.',
  )
}
const testSending = () =>
  act(
    'test',
    async () => {
      await $fetch('/api/settings/smtp/test', { method: 'POST', query: { mailAccountId: props.account!.id } })
      return 'Outgoing login and TLS verified. No email was sent.'
    },
    'The outgoing server did not accept this login.',
  )
</script>
<template>
  <form class="service-form settings-form" @submit.prevent="save">
    <div class="settings-form-grid">
      <UFormField label="Name" help="How it appears in the sidebar, e.g. Work."
        ><UInput v-model="draft.label" maxlength="100" class="w-full"
      /></UFormField>
      <UFormField label="Email address" help="The address you send from."
        ><UInput v-model="draft.email" type="email" autocomplete="email" class="w-full"
      /></UFormField>
    </div>
    <!-- &#47; keeps a literal "//" out of the attribute; the type checker misreads it as a comment. -->
    <UFormField
      label="IMAP server"
      help="A hostname, optionally with a port. Use imap:&#47;&#47; for STARTTLS on port 143."
      ><UInput v-model="draft.server" required placeholder="imap.example.com" class="w-full"
    /></UFormField>
    <div class="settings-form-grid">
      <UFormField label="Username"
        ><UInput v-model="draft.user" autocomplete="username" required class="w-full"
      /></UFormField>
      <UFormField
        label="Password or app password"
        :help="
          editing
            ? newLogin
              ? 'Enter the password for the new mailbox login.'
              : 'Leave blank to keep the saved password.'
            : undefined
        "
        ><UInput
          v-model="draft.password"
          type="password"
          autocomplete="new-password"
          :required="newLogin"
          class="w-full"
      /></UFormField>
    </div>

    <strong class="service-subhead">Outgoing mail</strong>
    <div class="settings-form-grid">
      <UFormField
        label="SMTP server"
        :help="editing ? undefined : 'Leave blank to send through the IMAP server.'"
        ><UInput
          v-model="outgoing.host"
          :required="editing"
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

    <template v-if="editing">
      <strong class="service-subhead">Special folders</strong>
      <p class="settings-note muted">
        Use the server’s special folders, or choose where each action puts mail.
      </p>
      <div class="settings-form-grid">
        <UFormField
          v-for="role in roles"
          :key="role"
          :label="mailRoleLabels[role]"
          :data-field="mailRoleLabels[role]"
          ><USelect v-model="folderChoice[role]" :items="folderItems" class="w-full"
        /></UFormField>
      </div>
    </template>

    <Suspense v-if="account">
      <MailReporterSettings :key="account.id" :mail-account-id="account.id" />
      <template #fallback>
        <SettingsGroup title="Receiving server"><USkeleton class="h-12 w-full" /></SettingsGroup>
      </template>
    </Suspense>

    <p class="settings-note muted">
      Postroom checks the incoming login with the server before saving. All connections require verified TLS,
      and passwords are encrypted for your account.
    </p>
    <UAlert v-if="error" color="error" variant="soft" :description="error" />
    <p v-if="notice" role="status" class="muted">{{ notice }}</p>
    <div class="settings-actions">
      <UButton type="submit" :loading="busy === 'save'" :disabled="!!busy">{{
        editing ? 'Save mailbox' : 'Connect'
      }}</UButton>
      <UButton
        v-if="editing"
        variant="outline"
        color="neutral"
        :loading="busy === 'test'"
        :disabled="!!busy"
        @click="testSending"
        >Test sending</UButton
      >
      <UButton variant="ghost" color="neutral" @click="emit('cancel')">Cancel</UButton>
    </div>
  </form>
</template>
