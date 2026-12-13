// Users: the reference's AdminUsersSettings: overview tiles, the user list with its menu (role,
// disable, reset link, delete), and invites with the sign-up policy.
import { signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { dateTime, formatCount, plural, relativeTime } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Badge, Button, Checkbox, Field, Menu, Select, Switch, TextField } from '../../../ui/controls'
import type { Tone } from '../../../ui/controls'
import { StatTile } from '../../../ui/layout'
import { Avatar, Icon } from '../../../ui/primitives'
import { isPhone } from '../../../ui/theme'
import { adminUserId } from '../../../api/adminUsers'
import { si } from '../icons'
import { LoadError, Note, SettingsGroup, SettingsRow, useAutosave, useSettingsAction } from '../kit'
import { lookClass } from '../../../ui/look'

type User = Schemas['UserSummary']
type Invite = Schemas['Invitation']
type Role = Schemas['Role']
type Link = { url: string; expiresAt: number }

function LinkBox(props: { link: Link; copy: (url: string) => void; hide?: () => void; children?: any }) {
  return <View accessibilityLiveRegion="polite" class={lookClass("gap-2 p-3 rounded-card bg-primary/10 border border-primary/30")}>
    {props.children}
    <View class="flex-row items-center gap-2">
      <Text testID="admin-link-url" class="flex-1 min-w-0 font-mono text-meta text-foreground-strong truncate">{props.link.url}</Text>
      <Button label="Copy" icon={si.copy} variant="soft" press={() => props.copy(props.link.url)} />
      {props.hide ? <Button icon={si.x} variant="ghost" tone="neutral" accessibilityLabel="Hide link" press={props.hide} /> : null}
    </View>
  </View>
}

export function UsersSection() {
  const { api, queries, toasts, now, settings } = useWorkspace()
  const overview = queries.query(() => ['settings', 'admin', 'overview'], () => api.get('/api/admin/overview'), { staleTime: 0 })
  const users = queries.query(() => ['settings', 'admin', 'users'], () => api.get('/api/admin/users'), { staleTime: 0 })
  const invites = queries.query(() => ['settings', 'admin', 'invites'], () => api.get('/api/admin/invites'), { staleTime: 0 })
  const refresh = () => Promise.all([overview.refetch(), users.refetch(), invites.refetch(), queries.invalidate(['settings', 'admin', 'audit'])])
  const { busy, error, act } = useSettingsAction(refresh)
  const me = () => settings.session.data()?.user?.accountId

  // Users
  const update = (user: User, change: { role?: Role; disabled?: boolean }) =>
    act(`user:${user.id}`, () => api.patch('/api/admin/users/{id}', { params: { id: adminUserId(user.id) }, body: change }), 'Could not update the user.')
  const deleting = signal<User | null>(null)
  const deleteConfirm = signal('')
  const deleteUser = () => act('delete', async () => {
    const user = deleting()!
    await api.delete('/api/admin/users/{id}', { params: { id: adminUserId(user.id) } })
    toasts.notify({ title: `${user.email} deleted` })
    deleting.set(null)
    deleteConfirm.set('')
  }, 'Could not delete the user.')
  const menuItems = (user: User) => {
    const self = user.id === me()
    return [
      // The reference's menu icons (AdminUsersSettings.vue).
      user.role === 'admin' ? { id: 'member', label: 'Make member', icon: si.user } : { id: 'admin', label: 'Make administrator', icon: si.shield },
      ...(self ? [] : [
        user.disabled_at ? { id: 'enable', label: 'Enable', icon: si['user-check'] } : { id: 'disable', label: 'Disable', icon: si['user-x'] },
        { id: 'reset', label: 'Create reset link…', icon: si['key-round'] },
        { id: 'delete', label: 'Delete…', icon: si['trash-2'], destructive: true },
      ]),
    ]
  }
  const choose = (user: User, id: string) => {
    if (id === 'member') void update(user, { role: 'user' })
    else if (id === 'admin') void update(user, { role: 'admin' })
    else if (id === 'enable') void update(user, { disabled: false })
    else if (id === 'disable') void update(user, { disabled: true })
    else if (id === 'reset') { resetting.set(user); resetClears.set(false); resetRevokes.set(true); resetLink.set(null); deleting.set(null) }
    else if (id === 'delete') { deleting.set(user); deleteConfirm.set(''); resetting.set(null) }
  }

  // Password reset links
  const resetting = signal<User | null>(null)
  const resetClears = signal(false)
  // A reset after a lost password or a takeover disconnects the user's apps too, unless unticked.
  const resetRevokes = signal(true)
  const resetLink = signal<Link | null>(null)
  const createReset = () => act('reset', async () => {
    resetLink.set(await api.post('/api/admin/users/{id}/reset', {
      params: { id: adminUserId(resetting()!.id) }, body: { clearTwoStep: resetClears(), revokeApps: resetRevokes() },
    }))
  }, 'Could not create the reset link.')

  // Invites
  const inviteEmail = signal('')
  const inviteRole = signal<Role>('user')
  const inviteDays = signal('7')
  const inviteNote = signal('')
  const createdLink = signal<Link | null>(null)
  const createInvite = () => act('invite', async () => {
    createdLink.set(await api.post('/api/admin/invites', { body: { email: inviteEmail().trim() || null, role: inviteRole(), days: Number(inviteDays()), note: inviteNote() } }))
    inviteEmail.set('')
    inviteNote.set('')
  }, 'Could not create the invite.')
  const copyLink = (url: string) => void toasts.copyText(url, { title: 'Link copied' }, 'Copy the link from the box instead')
  const revokeInvite = (invite: Invite) => act(`revoke:${invite.id}`, () => api.delete('/api/admin/invites/{id}', { params: { id: invite.id } }), 'Could not revoke the invite.')
  const inviteState = (invite: Invite): { label: string; tone: Tone } => {
    if (invite.used_at) return { label: 'Used', tone: 'success' }
    if (invite.expires_at < now()) return { label: 'Expired', tone: 'neutral' }
    return { label: 'Pending', tone: 'warning' }
  }

  // Sign-up policy
  const signup = useAutosave(() => overview.data() ? { open: overview.data()!.signup === 'open' } : null, {
    save: async ({ open }) => {
      await api.put('/api/admin/settings', { body: { signup: open ? 'open' : 'invite' } })
      await overview.refetch()
      await queries.invalidate(['settings', 'admin', 'audit'])
    },
    fallback: 'Could not change sign-up.',
  })

  const tiles = () => {
    const value = overview.data()
    return [
      { label: 'Users', value: value?.users.active, detail: plural(value?.users.admins ?? 0, 'administrator'), tone: 'c-green', icon: si.users },
      { label: 'Two-step or passkey', value: value?.users.two_step, detail: `of ${plural(value?.users.total ?? 0, 'account')}`, tone: 'c-blue', icon: si['shield-check'] },
      { label: 'Pending invites', value: value?.invites, detail: value?.signup === 'open' ? 'Sign-up is open' : 'Invite only', tone: 'c-yellow', icon: si['mail-plus'] },
      { label: 'Background jobs · 24 h', value: value?.queue.done, detail: `${value?.queue.running ?? 0} running · ${value?.queue.queued ?? 0} waiting · ${value?.queue.failed ?? 0} failed`, tone: 'c-purple', icon: si['list-checks'] },
    ]
  }

  return <View testID="settings-section-users" class="gap-4">
    {users.error() && !users.data() ? <LoadError title="Users could not be loaded" error={users.error()} retry={() => void refresh()} /> : null}
    {error() ? <Alert testID="users-error" tone="error" title={error()} /> : null}
    <View class="flex-row flex-wrap gap-3">
      {tiles().map(tile => <StatTile icon={tile.icon} label={tile.label} tone={tile.tone} value={formatCount(tile.value ?? 0)} detail={tile.detail} />)}
    </View>

    <SettingsGroup title="Users" padded testID="admin-users">
      <Note>Administrators manage accounts and invites. They cannot read anyone else's mail, calendars or contacts.</Note>
      <View>
        {(users.data() ?? []).map((user, i) => <View testID={'admin-user-' + user.id}
          class={'flex-row items-center gap-3 min-h-[60px] py-2 ' + (i ? 'border-t border-border ' : '') + (user.disabled_at ? 'opacity-60' : '')}>
          <Avatar name={user.name || user.email} size={34} />
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-small font-semibold text-foreground-strong truncate">{user.name || user.email}
              {user.id === me() ? <Text class="font-normal text-muted-foreground">{' · you'}</Text> : null}</Text>
            {user.name ? <Text class="text-meta text-muted-foreground truncate">{user.email}</Text> : null}
            <View class="flex-row flex-wrap gap-1 mt-0.5">
              {user.role === 'admin' ? <Badge label="Administrator" tone="primary" /> : null}
              {user.disabled_at ? <Badge label="Disabled" tone="error" /> : null}
              {user.has_totp ? <Badge label="Two-step" /> : null}
              {user.passkey_count ? <Badge label={`${user.passkey_count} ${user.passkey_count === 1 ? 'passkey' : 'passkeys'}`} /> : null}
              {!user.mail_connected ? <Badge label="No mailbox" variant="outline" /> : null}
            </View>
          </View>
          {isPhone() ? null : <View class="items-end">
            <Text class="text-meta text-muted-foreground">{'Joined ' + dateTime(user.created_at)}</Text>
            <Text class="text-meta text-muted-foreground">{`${user.session_count} ${user.session_count === 1 ? 'session' : 'sessions'}`}</Text>
          </View>}
          <Menu testID={'admin-user-menu-' + user.id} label={`Manage ${user.email}`} items={menuItems(user)} select={id => choose(user, id)}>
            <View class={lookClass("w-8 h-8 items-center justify-center rounded-control hover:bg-hover")}>
              <Icon src={busy() === `user:${user.id}` ? si['loader-circle'] : si.ellipsis} size={16} />
            </View>
          </Menu>
        </View>)}
      </View>

      {resetting() ? <View testID="admin-reset" class="gap-3 pt-3 border-t border-border">
        <Text class="text-meta text-foreground leading-[1.7]">{`A reset link lets ${resetting()!.email} choose a new password. It works once, for 24 hours, and signs them out of every browser and app session. Send it to them yourself; Postroom does not email it.`}</Text>
        <View class="flex-row items-center gap-2">
          <Checkbox testID="admin-reset-revoke" checked={resetRevokes()} change={resetRevokes.set} label="Also disconnect their apps: the MCP token and connected apps" />
          <Text focusable={false} importantForAccessibility="no" class="text-small text-foreground" onPress={() => resetRevokes.set(!resetRevokes())}>Also disconnect their apps: the MCP token and connected apps</Text>
        </View>
        {resetting()!.has_totp ? <View class="flex-row items-center gap-2">
          <Checkbox checked={resetClears()} change={resetClears.set} label="Also turn off two-step sign-in (they lost their phone too)" />
          <Text focusable={false} importantForAccessibility="no" class="text-small text-foreground" onPress={() => resetClears.set(!resetClears())}>Also turn off two-step sign-in (they lost their phone too)</Text>
        </View> : null}
        {resetLink() ? <LinkBox link={resetLink()!} copy={copyLink} /> : null}
        <View class="flex-row gap-2">
          {resetLink() ? null : <Button testID="admin-reset-create" label="Create reset link" icon={si.link} loading={busy() === 'reset'} press={createReset} />}
          <Button label={resetLink() ? 'Done' : 'Cancel'} variant="ghost" tone="neutral" press={() => resetting.set(null)} />
        </View>
      </View> : null}

      {deleting() ? <View testID="admin-delete" class="gap-3 pt-3 border-t border-border">
        <Alert tone="error" icon={si['triangle-alert']} title={`Delete ${deleting()!.email}?`}
          description="This removes the account and everything Postroom stored for it: the mail index, tags, settings, calendars and contacts. Nothing on their mail or groupware servers is touched." />
        <Field label={`Type ${deleting()!.email} to confirm`}>
          <TextField testID="admin-delete-confirm" accessibilityLabel={`Type ${deleting()!.email} to confirm`} value={deleteConfirm()} change={deleteConfirm.set} />
        </Field>
        <View class="flex-row gap-2">
          <Button testID="admin-delete-submit" label="Delete account" tone="error" loading={busy() === 'delete'} disabled={deleteConfirm() !== deleting()!.email} press={deleteUser} />
          <Button label="Cancel" variant="ghost" tone="neutral" press={() => deleting.set(null)} />
        </View>
      </View> : null}
    </SettingsGroup>

    <SettingsGroup title="Invites" padded autosave={signup} testID="admin-invites">
      <View class="-mt-3.5">
        <SettingsRow title="Open sign-up" description="Anyone who can reach this Postroom may create an account. Otherwise, only invite links work."
          toggle={() => { const d = signup.draft(); if (d) signup.change({ open: !d.open }) }}>
          <Switch testID="admin-signup" label="Open sign-up" disabled={!signup.draft()} checked={!!signup.draft()?.open} change={value => signup.change({ open: value })} />
        </SettingsRow>
      </View>
      <View class="gap-3 pt-3 border-t border-border">
        <View class={isPhone() ? 'gap-3' : 'flex-row gap-3'}>
          <Field label="Email (optional)" description="Locks the invite to this address." class="flex-[2]">
            <TextField testID="invite-email" accessibilityLabel="Email (optional)" placeholder="anyone" value={inviteEmail()} change={inviteEmail.set} />
          </Field>
          <Field label="Role" class="flex-1">
            <Select label="Role" value={inviteRole()} change={value => inviteRole.set(value as Role)}
              items={[{ label: 'Member', value: 'user' }, { label: 'Administrator', value: 'admin' }]} />
          </Field>
          <Field label="Valid for" class="flex-1">
            <Select label="Valid for" value={inviteDays()} change={inviteDays.set}
              items={[{ label: '1 day', value: '1' }, { label: '7 days', value: '7' }, { label: '30 days', value: '30' }]} />
          </Field>
        </View>
        <Field label="Note (optional)">
          <TextField testID="invite-note" accessibilityLabel="Note (optional)" placeholder="Who it is for" value={inviteNote()} change={value => inviteNote.set(value.slice(0, 200))} submit={createInvite} />
        </Field>
        <View class="flex-row">
          <Button testID="invite-create" label="Create invite link" icon={si.link} loading={busy() === 'invite'} press={createInvite} />
        </View>
      </View>
      {createdLink() ? <LinkBox link={createdLink()!} copy={copyLink} hide={() => createdLink.set(null)}>
        <Text class="text-meta text-foreground leading-[1.7]">{`Send this link to the person you are inviting. It is shown only now and works once, until ${dateTime(createdLink()!.expiresAt)}.`}</Text>
      </LinkBox> : null}
      {invites.data()?.length ? <View>
        {invites.data()!.map((invite, i) => <View testID={'invite-' + invite.id} class={'flex-row items-center gap-3 min-h-[60px] py-2 ' + (i ? 'border-t border-border' : '')}>
          <Badge label={inviteState(invite).label} tone={inviteState(invite).tone} />
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-small font-semibold text-foreground-strong truncate">{invite.email || 'Anyone with the link'}</Text>
            <Text class="text-meta text-muted-foreground truncate">{(invite.role === 'admin' ? 'Administrator' : 'Member')
              + (invite.note ? ` · ${invite.note}` : '') + ' · '
              + (invite.used_at ? `used by ${invite.used_by_email || 'a deleted account'} ${relativeTime(invite.used_at, now())}`
                : invite.expires_at > now() ? `expires ${relativeTime(invite.expires_at, now())}` : `expired ${relativeTime(invite.expires_at, now())}`)}</Text>
          </View>
          {!invite.used_at && invite.expires_at > now()
            ? <Button testID={'invite-revoke-' + invite.id} label="Revoke" size="sm" variant="ghost" tone="error" loading={busy() === `revoke:${invite.id}`} press={() => void revokeInvite(invite)} />
            : null}
        </View>)}
      </View> : null}
    </SettingsGroup>
  </View>
}
