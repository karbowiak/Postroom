// Profile: the reference's ProfileSettings (name, sign-in email, role), then the export of your
// data, above SystemSettings in its user scope (your index, storage, AI and groupware figures).
import { signal, View } from 'nsh'
import { loadFailed } from '../../../state/query'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Badge, Button, Field, TextField } from '../../../ui/controls'
import { LoadError, Note, SettingsGroup, SettingsRow, useAutosave, useSettingsAction } from '../kit'
import { DataExportSettings } from './DataExportSettings'
import { SystemFigures } from './SystemSection'

export function useProfile() {
  const { api, queries } = useWorkspace()
  return queries.query(() => ['settings', 'account'], () => api.get('/api/account'), { staleTime: 0 })
}

function ProfileSettings() {
  const { api, toasts, queries } = useWorkspace()
  const profile = useProfile()
  const { busy, error, act } = useSettingsAction(() => profile.refetch())

  // The name saves after a pause in typing, or on Return.
  const profileName = useAutosave(() => profile.data() ? { name: profile.data()!.name } : null, {
    save: async value => {
      await api.patch('/api/account', { body: value })
      await profile.refetch()
      await queries.invalidate(['auth', 'session'])
    },
    validate: value => ({ name: value.name.length > 120 ? 'Use at most 120 characters.' : '' }),
    fallback: 'Could not save your name.',
  })

  const emailOpen = signal(false)
  const email = signal('')
  const password = signal('')
  const saveEmail = () => act('email', async () => {
    await api.put('/api/account/email', { body: { email: email(), password: password() } })
    emailOpen.set(false)
    email.set('')
    password.set('')
    await queries.invalidate(['auth', 'session'])
    await queries.invalidate(['status'])
    toasts.notify({ title: 'Email changed', description: 'Sign in with the new address from now on.', tone: 'success' })
  }, 'Could not change your email.')

  const failed = loadFailed(profile)
  return <View class="gap-4">
    {failed()
      ? <LoadError title="Your profile could not be loaded" error={profile.error()} retry={() => void profile.refetch()} />
      : null}
    {error() ? <Alert tone="error" title={error()} /> : null}
    <SettingsGroup title="Profile" autosave={profileName} testID="profile-group">
      <SettingsRow title="Email" description={profile.data()?.email}>
        {profile.data() && !emailOpen()
          ? <Button testID="profile-email-change" label="Change" size="sm" variant="soft" tone="neutral"
            press={() => { email.set(profile.data()!.email); password.set(''); emailOpen.set(true) }} />
          : null}
      </SettingsRow>
      {emailOpen() ? <View class="gap-3 pb-3.5">
        <View class="flex-row flex-wrap gap-3">
          <Field label="New email" class="flex-1 min-w-[200px]">
            <TextField testID="profile-new-email" accessibilityLabel="New email" value={email()} change={email.set} submit={saveEmail} />
          </Field>
          <Field label="Your password" class="flex-1 min-w-[200px]">
            <TextField testID="profile-email-password" accessibilityLabel="Your password" masked value={password()} change={password.set} submit={saveEmail} />
          </Field>
        </View>
        <Note>This is the email you sign in with. Your mailbox and the address mail is sent from stay the same.</Note>
        <View class="flex-row gap-2">
          <Button testID="profile-email-save" label="Change email" loading={busy() === 'email'} disabled={!email() || !password()} press={saveEmail} />
          <Button label="Cancel" variant="ghost" tone="neutral" press={() => emailOpen.set(false)} />
        </View>
      </View> : null}
      <SettingsRow title="Role" description="Administrators also see Users, Audit log and System.">
        <Badge tone={profile.data()?.role === 'admin' ? 'primary' : 'neutral'} label={profile.data()?.role === 'admin' ? 'Administrator' : 'Member'} />
      </SettingsRow>
      <SettingsRow title="Name" error={profileName.errors().name || undefined}>
        <TextField testID="profile-name" accessibilityLabel="Name" class="w-full tablet:w-[320px]"
          value={profileName.draft()?.name ?? ''} change={value => profileName.edit({ name: value })} submit={() => profileName.flush()} />
      </SettingsRow>
    </SettingsGroup>
  </View>
}

export function ProfileSection() {
  return <View testID="settings-section-profile" class="gap-4">
    <ProfileSettings />
    <DataExportSettings />
    <SystemFigures scope="user" />
  </View>
}

