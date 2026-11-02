<script setup lang="ts">
import { useAccountQuery } from '../composables/useAccountQuery'
import { requestErrorMessage } from '~/utils/request-error'
import { formatDateTime } from '~/utils/dates'
import { relativeTime } from '~/utils/background-jobs'

type Role = 'admin' | 'user'
type User = {
  id: string
  email: string
  name: string
  role: Role
  created_at: number
  disabled_at: number | null
  has_password: boolean
  has_totp: boolean
  mail_connected: boolean
  passkey_count: number
  session_count: number
}
type Invite = {
  id: string
  email: string | null
  role: Role
  note: string
  created_at: number
  expires_at: number
  used_at: number | null
  used_by_email: string | null
}
type Overview = {
  users: { total: number; active: number; admins: number; two_step: number; without_password: number }
  invites: number
  queue: { running: number; queued: number; done: number; failed: number }
  signup: 'invite' | 'open'
}

/** Users (with invites and sign-up) or the audit log. */
withDefaults(defineProps<{ part?: 'users' | 'audit' }>(), { part: 'users' })
const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
const me = computed(() => session.value?.user?.accountId)
const overviewQuery = useAccountQuery(
  'admin-overview',
  request => request<Overview>('/api/admin/overview'),
  0,
)
const usersQuery = useAccountQuery('admin-users', request => request<User[]>('/api/admin/users'), 0)
const invitesQuery = useAccountQuery('admin-invites', request => request<Invite[]>('/api/admin/invites'), 0)
const overview = overviewQuery.data
const users = usersQuery.data
const invites = invitesQuery.data
type AuditEntry = {
  id: number
  actor_email: string
  action: string
  target_email: string
  detail: string
  created_at: number
}
const auditQuery = useAccountQuery('admin-audit', request => request<AuditEntry[]>('/api/admin/audit'), 0)
const audit = auditQuery.data
const refresh = () =>
  Promise.all([overviewQuery.refetch(), usersQuery.refetch(), invitesQuery.refetch(), auditQuery.refetch()])
const auditLabels: Record<string, string> = {
  'user.role': 'changed the role of',
  'user.disable': 'disabled',
  'user.enable': 'enabled',
  'user.delete': 'deleted',
  'user.reset-link': 'created a password reset link for',
  'invite.create': 'created an invite',
  'invite.revoke': 'revoked an invite',
  'signup.change': 'changed sign-up',
  'account.email': 'changed their sign-in email',
  'account.password-reset': 'reset their password',
}
const showAllAudit = ref(false)

const toast = useToast()
const busy = ref('')
const error = ref('')
async function act(name: string, work: () => Promise<unknown>, fallback: string) {
  busy.value = name
  error.value = ''
  try {
    await work()
    await refresh()
  } catch (e) {
    error.value = requestErrorMessage(e, fallback)
  } finally {
    busy.value = ''
  }
}
const now = ref(Date.now())
const date = (value: number) => formatDateTime(new Date(value).toISOString())

// Users
const update = (user: User, change: { role?: Role; disabled?: boolean }) =>
  act(
    `user:${user.id}`,
    () => $fetch(`/api/admin/users/${user.id}`, { method: 'PATCH', body: change }),
    'Could not update the user.',
  )
const deleting = ref<User | null>(null)
const deleteConfirm = ref('')
const deleteUser = () =>
  act(
    'delete',
    async () => {
      await $fetch(`/api/admin/users/${deleting.value!.id}`, { method: 'DELETE' })
      toast.add({ title: `${deleting.value!.email} deleted` })
      deleting.value = null
      deleteConfirm.value = ''
    },
    'Could not delete the user.',
  )
function userMenu(user: User) {
  const self = user.id === me.value
  return [
    [
      user.role === 'admin'
        ? { label: 'Make member', icon: 'i-lucide-user', onSelect: () => update(user, { role: 'user' }) }
        : {
            label: 'Make administrator',
            icon: 'i-lucide-shield',
            onSelect: () => update(user, { role: 'admin' }),
          },
    ],
    self
      ? []
      : [
          user.disabled_at
            ? {
                label: 'Enable',
                icon: 'i-lucide-user-check',
                onSelect: () => update(user, { disabled: false }),
              }
            : {
                label: 'Disable',
                icon: 'i-lucide-user-x',
                onSelect: () => update(user, { disabled: true }),
              },
          {
            label: 'Create reset link…',
            icon: 'i-lucide-key-round',
            onSelect: () => {
              resetting.value = user
              resetClearsTwoStep.value = false
              resetLink.value = null
            },
          },
          {
            label: 'Delete…',
            icon: 'i-lucide-trash-2',
            color: 'error' as const,
            onSelect: () => {
              deleting.value = user
              deleteConfirm.value = ''
            },
          },
        ],
  ].filter(group => group.length)
}

// Password reset links
const resetting = ref<User | null>(null)
const resetClearsTwoStep = ref(false)
const resetLink = ref<{ url: string; expiresAt: number } | null>(null)
const createReset = () =>
  act(
    'reset',
    async () => {
      resetLink.value = await $fetch(`/api/admin/users/${resetting.value!.id}/reset`, {
        method: 'POST',
        body: { clearTwoStep: resetClearsTwoStep.value },
      })
    },
    'Could not create the reset link.',
  )

// Invites
const inviteDraft = reactive({ email: '', role: 'user' as Role, days: 7, note: '' })
const createdLink = ref<{ url: string; expiresAt: number } | null>(null)
const createInvite = () =>
  act(
    'invite',
    async () => {
      createdLink.value = await $fetch('/api/admin/invites', { method: 'POST', body: inviteDraft })
      Object.assign(inviteDraft, { email: '', note: '' })
    },
    'Could not create the invite.',
  )
async function copyLink(url: string) {
  try {
    await navigator.clipboard.writeText(url)
    toast.add({ title: 'Link copied' })
  } catch {
    toast.add({ title: 'Copy the link from the box instead', color: 'warning' })
  }
}
const revokeInvite = (invite: Invite) =>
  act(
    `revoke:${invite.id}`,
    () => $fetch(`/api/admin/invites/${invite.id}`, { method: 'DELETE' }),
    'Could not revoke the invite.',
  )
function inviteState(invite: Invite) {
  if (invite.used_at) return { label: 'Used', color: 'success' as const }
  if (invite.expires_at < now.value) return { label: 'Expired', color: 'neutral' as const }
  return { label: 'Pending', color: 'warning' as const }
}

// Sign-up policy
const signupOpen = computed(() => overview.value?.signup === 'open')
const setSignup = (open: boolean) =>
  act(
    'signup',
    () => $fetch('/api/admin/settings', { method: 'PUT', body: { signup: open ? 'open' : 'invite' } }),
    'Could not change sign-up.',
  )

const tiles = computed(() => {
  const value = overview.value
  return [
    {
      label: 'Users',
      value: value?.users.active,
      detail: `${value?.users.admins ?? 0} administrators`,
      tone: 'emerald',
      icon: 'i-lucide-users',
    },
    {
      label: 'Two-step or passkey',
      value: value?.users.two_step,
      detail: `of ${value?.users.total ?? 0} accounts`,
      tone: 'blue',
      icon: 'i-lucide-shield-check',
    },
    {
      label: 'Pending invites',
      value: value?.invites,
      detail: signupOpen.value ? 'Sign-up is open' : 'Invite only',
      tone: 'amber',
      icon: 'i-lucide-mail-plus',
    },
    {
      label: 'Background jobs · 24 h',
      value: value?.queue.done,
      detail: `${value?.queue.running ?? 0} running · ${value?.queue.queued ?? 0} waiting · ${value?.queue.failed ?? 0} failed`,
      tone: 'violet',
      icon: 'i-lucide-list-checks',
    },
  ]
})
</script>

<template>
  <div class="settings-stack admin-settings">
    <UAlert v-if="error" color="error" variant="soft" :description="error" />

    <div v-if="part === 'users'" class="admin-tiles">
      <div v-for="tile in tiles" :key="tile.label" :class="['admin-tile', `tone-${tile.tone}`]">
        <span class="admin-tile-label"><UIcon :name="tile.icon" />{{ tile.label }}</span>
        <strong>{{ (tile.value ?? 0).toLocaleString('en-GB') }}</strong>
        <span>{{ tile.detail }}</span>
      </div>
    </div>

    <section v-if="part === 'users'" class="setting-group" aria-labelledby="admin-users">
      <h3 id="admin-users" class="setting-group-title">Users</h3>
      <p class="settings-note muted">
        Administrators manage accounts and invites. They cannot read anyone else's mail, calendars or
        contacts.
      </p>
      <ul class="admin-users">
        <li v-for="user in users" :key="user.id" :class="{ disabled: user.disabled_at }">
          <span class="admin-avatar" aria-hidden="true">{{
            (user.name || user.email)[0]!.toUpperCase()
          }}</span>
          <div class="admin-user-copy">
            <strong
              >{{ user.name || user.email }}<span v-if="user.id === me" class="muted"> · you</span></strong
            >
            <span v-if="user.name">{{ user.email }}</span>
            <span class="admin-badges">
              <UBadge v-if="user.role === 'admin'" size="sm" color="primary" variant="subtle"
                >Administrator</UBadge
              >
              <UBadge v-if="user.disabled_at" size="sm" color="error" variant="subtle">Disabled</UBadge>
              <UBadge v-if="!user.has_password" size="sm" color="warning" variant="subtle"
                >No password</UBadge
              >
              <UBadge v-if="user.has_totp" size="sm" color="neutral" variant="subtle">Two-step</UBadge>
              <UBadge v-if="user.passkey_count" size="sm" color="neutral" variant="subtle"
                >{{ user.passkey_count }} {{ user.passkey_count === 1 ? 'passkey' : 'passkeys' }}</UBadge
              >
              <UBadge v-if="!user.mail_connected" size="sm" color="neutral" variant="outline"
                >No mailbox</UBadge
              >
            </span>
          </div>
          <span class="admin-user-meta"
            >Joined {{ date(user.created_at) }}<br />{{ user.session_count }}
            {{ user.session_count === 1 ? 'session' : 'sessions' }}</span
          >
          <UDropdownMenu :items="userMenu(user)" :content="{ align: 'end' }">
            <UButton
              icon="i-lucide-ellipsis"
              variant="ghost"
              color="neutral"
              :aria-label="`Manage ${user.email}`"
              :loading="busy === `user:${user.id}`"
            />
          </UDropdownMenu>
        </li>
      </ul>
      <form v-if="resetting" class="settings-form admin-delete" @submit.prevent="createReset">
        <p class="settings-note">
          A reset link lets <strong>{{ resetting.email }}</strong> choose a new password. It works once, for
          24 hours, and signs them out everywhere. Send it to them yourself; Postroom does not email it.
        </p>
        <UCheckbox
          v-if="resetting.has_totp"
          v-model="resetClearsTwoStep"
          label="Also turn off two-step sign-in (they lost their phone too)"
        />
        <div v-if="resetLink" class="admin-link" role="status">
          <div class="admin-link-row">
            <code>{{ resetLink.url }}</code>
            <UButton icon="i-lucide-copy" variant="soft" @click="copyLink(resetLink.url)">Copy</UButton>
          </div>
        </div>
        <div class="settings-actions">
          <UButton v-if="!resetLink" type="submit" icon="i-lucide-link" :loading="busy === 'reset'"
            >Create reset link</UButton
          >
          <UButton variant="ghost" color="neutral" @click="resetting = null">{{
            resetLink ? 'Done' : 'Cancel'
          }}</UButton>
        </div>
      </form>
      <form v-if="deleting" class="settings-form admin-delete" @submit.prevent="deleteUser">
        <UAlert
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          :title="`Delete ${deleting.email}?`"
          description="This removes the account and everything Postroom stored for it: the mail index, tags, settings, calendars and contacts. Nothing on their mail or groupware servers is touched."
        />
        <UFormField :label="`Type ${deleting.email} to confirm`"
          ><UInput v-model="deleteConfirm" autocomplete="off" class="w-full"
        /></UFormField>
        <div class="settings-actions">
          <UButton
            type="submit"
            color="error"
            :loading="busy === 'delete'"
            :disabled="deleteConfirm !== deleting.email"
            >Delete account</UButton
          >
          <UButton variant="ghost" color="neutral" @click="deleting = null">Cancel</UButton>
        </div>
      </form>
    </section>

    <section v-if="part === 'users'" class="setting-group" aria-labelledby="admin-invites">
      <h3 id="admin-invites" class="setting-group-title">Invites</h3>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>Open sign-up</strong>
          <span
            >Anyone who can reach this Postroom may create an account. Otherwise, only invite links
            work.</span
          >
        </div>
        <USwitch
          :model-value="signupOpen"
          :loading="busy === 'signup'"
          aria-label="Open sign-up"
          @update:model-value="setSignup"
        />
      </div>
      <form class="settings-form admin-invite-form" @submit.prevent="createInvite">
        <div class="admin-invite-grid">
          <UFormField label="Email (optional)" help="Locks the invite to this address."
            ><UInput v-model="inviteDraft.email" type="email" placeholder="anyone" class="w-full"
          /></UFormField>
          <UFormField label="Role"
            ><USelect
              v-model="inviteDraft.role"
              :items="[
                { label: 'Member', value: 'user' },
                { label: 'Administrator', value: 'admin' },
              ]"
              class="w-full"
          /></UFormField>
          <UFormField label="Valid for"
            ><USelect
              v-model="inviteDraft.days"
              :items="[
                { label: '1 day', value: 1 },
                { label: '7 days', value: 7 },
                { label: '30 days', value: 30 },
              ]"
              class="w-full"
          /></UFormField>
        </div>
        <UFormField label="Note (optional)"
          ><UInput v-model="inviteDraft.note" maxlength="200" placeholder="Who it is for" class="w-full"
        /></UFormField>
        <div class="settings-actions">
          <UButton type="submit" icon="i-lucide-link" :loading="busy === 'invite'"
            >Create invite link</UButton
          >
        </div>
      </form>
      <div v-if="createdLink" class="admin-link" role="status">
        <p class="settings-note">
          Send this link to the person you are inviting. It is shown only now and works once, until
          {{ date(createdLink.expiresAt) }}.
        </p>
        <div class="admin-link-row">
          <code>{{ createdLink.url }}</code>
          <UButton icon="i-lucide-copy" variant="soft" @click="copyLink(createdLink.url)">Copy</UButton>
          <UButton
            icon="i-lucide-x"
            variant="ghost"
            color="neutral"
            aria-label="Hide link"
            @click="createdLink = null"
          />
        </div>
      </div>
      <ul v-if="invites?.length" class="admin-invites">
        <li v-for="invite in invites" :key="invite.id">
          <UBadge size="sm" :color="inviteState(invite).color" variant="subtle">{{
            inviteState(invite).label
          }}</UBadge>
          <div class="admin-user-copy">
            <strong>{{ invite.email || 'Anyone with the link' }}</strong>
            <span
              >{{ invite.role === 'admin' ? 'Administrator' : 'Member'
              }}<template v-if="invite.note"> · {{ invite.note }}</template> ·
              <template v-if="invite.used_at"
                >used by {{ invite.used_by_email || 'a deleted account' }}
                {{ relativeTime(invite.used_at, now) }}</template
              >
              <template v-else-if="invite.expires_at > now"
                >expires {{ relativeTime(invite.expires_at, now) }}</template
              >
              <template v-else>expired {{ relativeTime(invite.expires_at, now) }}</template></span
            >
          </div>
          <UButton
            v-if="!invite.used_at && invite.expires_at > now"
            size="sm"
            variant="ghost"
            color="error"
            :loading="busy === `revoke:${invite.id}`"
            @click="revokeInvite(invite)"
            >Revoke</UButton
          >
        </li>
      </ul>
    </section>

    <section v-if="part === 'audit'" class="setting-group" aria-labelledby="admin-audit">
      <h3 id="admin-audit" class="setting-group-title">Audit log</h3>
      <p class="settings-note muted">Changes to users, invites and sign-up, newest first.</p>
      <ol v-if="audit?.length" class="admin-audit">
        <li v-for="entry in showAllAudit ? audit : audit.slice(0, 8)" :key="entry.id">
          <span
            ><strong>{{ entry.actor_email || 'A deleted account' }}</strong>
            {{ auditLabels[entry.action] || entry.action }}
            <strong v-if="entry.target_email && !entry.action.startsWith('account.')">{{
              entry.target_email
            }}</strong
            ><span v-if="entry.detail" class="muted"> · {{ entry.detail }}</span></span
          >
          <time :datetime="new Date(entry.created_at).toISOString()" :title="date(entry.created_at)">{{
            relativeTime(entry.created_at, now)
          }}</time>
        </li>
      </ol>
      <p v-else class="settings-note muted">Nothing recorded yet.</p>
      <UButton
        v-if="(audit?.length || 0) > 8"
        variant="link"
        color="neutral"
        size="sm"
        @click="showAllAudit = !showAllAudit"
        >{{ showAllAudit ? 'Show fewer' : `Show all ${audit!.length}` }}</UButton
      >
    </section>
  </div>
</template>

<style scoped>
.admin-tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
}

.admin-tile {
  display: grid;
  gap: 4px;
  align-content: start;
  padding: 14px 16px;
  font-size: 12px;
  color: var(--muted);
  background: color-mix(in oklab, var(--subtle) 40%, transparent);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.admin-tile strong {
  font-size: 24px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
}

.admin-tile-label {
  display: flex;
  gap: 7px;
  align-items: center;
  font-weight: 600;
}

.admin-tile-label .iconify {
  color: var(--tone);
}

.admin-users,
.admin-invites {
  display: grid;
  padding: 0;
  margin: 8px 0;
  list-style: none;
}

.admin-users li,
.admin-invites li {
  display: flex;
  gap: 12px;
  align-items: center;
  min-height: 60px;
  padding-block: 8px;
  border-top: 1px solid var(--line);
}

.admin-users li:first-child,
.admin-invites li:first-child {
  border-top: 0;
}

.admin-users li.disabled {
  opacity: 0.6;
}

.admin-avatar {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 34px;
  height: 34px;
  font-weight: 700;
  color: var(--accent);
  background: color-mix(in oklab, var(--accent) 16%, transparent);
  border-radius: 50%;
}

.admin-user-copy {
  display: grid;
  flex: 1;
  gap: 2px;
  min-width: 0;
  font-size: 13px;
}

.admin-user-copy > span {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.admin-badges {
  display: flex !important;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}

.admin-user-meta {
  font-size: 12px;
  color: var(--muted);
  text-align: right;
}

.admin-delete,
.admin-invite-form {
  margin-top: 12px;
}

.admin-invite-grid {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
}

.admin-link {
  display: grid;
  gap: 8px;
  padding: 12px;
  margin-top: 12px;
  background: color-mix(in oklab, var(--accent) 10%, transparent);
  border: 1px solid color-mix(in oklab, var(--accent) 30%, transparent);
  border-radius: var(--radius-card);
}

.admin-link-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.admin-link-row code {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  white-space: nowrap;
}

.admin-audit {
  display: grid;
  padding: 0;
  margin: 8px 0;
  font-size: 13px;
  list-style: none;
}

.admin-audit li {
  display: flex;
  gap: 12px;
  align-items: baseline;
  justify-content: space-between;
  padding-block: 8px;
  border-top: 1px solid var(--line);
}

.admin-audit li:first-child {
  border-top: 0;
}

.admin-audit time {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--muted);
}

@media (width <= 640px) {
  .admin-user-meta {
    display: none;
  }

  .admin-invite-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
