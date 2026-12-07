<script setup lang="ts">
import PersonAvatar from './PersonAvatar.vue'
import StatTile from './StatTile.vue'
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useClipboardCopy } from '~/composables/useClipboardCopy'
import { useAccountId, useAccountQuery } from '../composables/useAccountQuery'
import { useNow } from '~/composables/useNow'
import { useAutosave } from '~/composables/useAutosave'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { formatDateTime } from '~/utils/dates'
import { relativeTime } from '~/utils/time'

type Role = 'admin' | 'user'
type User = {
  id: string
  email: string
  name: string
  role: Role
  created_at: number
  disabled_at: number | null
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
  users: { total: number; active: number; admins: number; two_step: number }
  invites: number
  queue: { running: number; queued: number; done: number; failed: number }
  signup: 'invite' | 'open'
}

const me = useAccountId()
const overviewQuery = useAccountQuery('admin-overview', request => request<Overview>('/api/admin/overview'), {
  staleTime: 0,
})
const usersQuery = useAccountQuery('admin-users', request => request<User[]>('/api/admin/users'), {
  staleTime: 0,
})
const invitesQuery = useAccountQuery('admin-invites', request => request<Invite[]>('/api/admin/invites'), {
  staleTime: 0,
})
const overview = overviewQuery.data
const users = usersQuery.data
const invites = invitesQuery.data
const refresh = () => Promise.all([overviewQuery.refetch(), usersQuery.refetch(), invitesQuery.refetch()])
const toast = useToast()
const { busy, error, act } = useSettingsAction(refresh)
const now = useNow()
const date = (value: number) => formatDateTime(value)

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
  const self = user.id === me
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
const copy = useClipboardCopy()
const copyLink = (url: string) =>
  copy(url, { success: 'Link copied', failure: 'Copy the link from the box instead' })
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
const signup = useAutosave(
  computed(() => (overview.value ? { open: overview.value.signup === 'open' } : null)),
  {
    save: async ({ open }) => {
      await $fetch('/api/admin/settings', { method: 'PUT', body: { signup: open ? 'open' : 'invite' } })
      await overviewQuery.refetch()
    },
    fallback: 'Could not change sign-up.',
  },
)
const { draft: signupDraft } = signup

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
      detail: value?.signup === 'open' ? 'Sign-up is open' : 'Invite only',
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

    <div class="stat-tiles admin-tiles">
      <StatTile
        v-for="tile in tiles"
        :key="tile.label"
        :icon="tile.icon"
        :label="tile.label"
        :tone="tile.tone"
        :value="(tile.value ?? 0).toLocaleString('en-GB')"
        :detail="tile.detail"
      />
    </div>

    <SettingsGroup :class="{ 'setting-group-padded': resetting || deleting }" title="Users">
      <p class="settings-note muted">
        Administrators manage accounts and invites. They cannot read anyone else's mail, calendars or
        contacts.
      </p>
      <ul class="admin-users">
        <li v-for="user in users" :key="user.id" :class="{ disabled: user.disabled_at }">
          <PersonAvatar :name="user.name || user.email" class="admin-avatar" aria-hidden="true" />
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
    </SettingsGroup>

    <SettingsGroup class="setting-group-padded" title="Invites" :autosave="signup">
      <SettingsRow
        title="Open sign-up"
        description="Anyone who can reach this Postroom may create an account. Otherwise, only invite links work."
      >
        <USwitch
          :model-value="signupDraft.open"
          aria-label="Open sign-up"
          @update:model-value="value => signup.change({ open: value })"
        />
      </SettingsRow>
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
    </SettingsGroup>
  </div>
</template>

<style scoped>
.admin-tiles {
  --stat-min: 170px;
  --stat-tracking: normal;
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
  width: 34px;
  height: 34px;
}

.admin-user-copy {
  display: grid;
  flex: 1;
  gap: 2px;
  min-width: 0;
  font-size: var(--text-small);
}

.admin-user-copy > span {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--text-meta);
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
  font-size: var(--text-meta);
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
  font-size: var(--text-meta);
  white-space: nowrap;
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
