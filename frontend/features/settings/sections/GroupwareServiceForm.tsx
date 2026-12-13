// Adds calendars or contacts (Nextcloud, CalDAV, CardDAV), or edits them in place via
// POST /api/accounts and PUT /api/accounts/{id}. Saved accounts can be tested with POST /api/accounts/{id}/test.
import { signal } from 'nsh'
import type { Schemas } from '../../../api/client'
import { useWorkspace } from '../../../state/workspace'
import { Button, Field, Select, TextField } from '../../../ui/controls'
import { Note, useSettingsAction } from '../kit'
import { groupwareKinds, groupwareSyncIntervals } from './accountProviders'
import type { GroupwareKind } from './accountProviders'
import { FormActions, FormCell, FormFeedback, FormGrid, ServiceForm } from './formParts'

/** A saved groupware login: a Nextcloud account or one DAV service from AccountView. */
export interface GroupwareTarget {
  kind: GroupwareKind
  id: number
  label: string
  url: string
  username: string
  parentId?: number | null
  /** Seconds between syncs, or null for the default interval. */
  syncSeconds: number | null
}

export function GroupwareServiceForm(props: {
  kind: GroupwareKind
  target?: GroupwareTarget | null
  parentId?: number | null
  bare?: boolean
  saved: (message: string) => void
  cancel: () => void
}) {
  const { api, queries } = useWorkspace()
  const target = props.target ?? null
  const look = groupwareKinds[props.kind]
  const label = signal(target?.label ?? '')
  const url = signal(target?.url ?? '')
  const user = signal(target?.username ?? '')
  const password = signal('')
  const minutes = signal(target?.syncSeconds == null ? '-1' : String(Math.round(target.syncSeconds / 60)))
  const { busy, error, notice, act } = useSettingsAction()
  // Per service the contract takes 60 s to a day, or null for the default; manual refresh is a default only.
  const intervals = [{ label: 'Default interval', value: '-1' }, ...groupwareSyncIntervals.filter(item => item.value > 0).map(item => ({ label: item.label, value: String(item.value) }))]
  /** An edit to another server or username checks a new login, so it needs the password. */
  const newLogin = () => {
    if (!target) return true
    return url().trim() !== target.url || user().trim() !== target.username
  }
  const login = () => {
    if (!url().trim()) throw new Error('Enter the server URL.')
    if (!user().trim()) throw new Error('Enter the username.')
    if (!password() && newLogin()) {
      throw new Error(!target ? 'Enter the password or app password.' : 'Enter the password for the new server or username.')
    }
    return { url: url().trim(), username: user().trim(), password: password() }
  }
  const syncSeconds = () => (minutes() === '-1' ? null : Number(minutes()) * 60)

  const test = () => act('test', async () => {
    await api.post('/api/accounts/{id}/test', { params: { id: target!.id } })
    return 'The saved login works.'
  }, 'Connection failed. Check the server address, username and app password.')

  const save = () => act('save', async () => {
    const { password: typed, ...rest } = login()
    const body: Schemas['AccountInput'] = {
      type: props.kind,
      ...rest,
      label: label().trim() || look.label,
      parentId: props.parentId ?? target?.parentId ?? null,
      syncIntervalSeconds: syncSeconds(),
      ...(typed ? { password: typed } : {}),
    }
    if (target) await api.put('/api/accounts/{id}', { params: { id: target.id }, body })
    else await api.post('/api/accounts', { body })
    await Promise.all([
      queries.invalidate(['accounts']), queries.invalidate(['settings']), queries.invalidate(['calendar']),
      queries.invalidate(['contacts']), queries.invalidate(['status']),
    ])
    props.saved(target ? 'Account saved' : 'Connected')
  }, 'Could not save the account.')

  return <ServiceForm bare={props.bare} testID={target ? `dav-form-${target.kind}-${target.id}` : 'dav-form-new'}>
    <Field label="Name" description="How it appears in lists, e.g. Work or Family.">
      <TextField testID="dav-form-label" accessibilityLabel="Name" placeholder={look.label} value={label()} change={label.set} />
    </Field>
    <Field label="Server URL" required description={look.urlHint}>
      <TextField testID="dav-form-url" accessibilityLabel="Server URL" placeholder="https://" value={url()} change={url.set} />
    </Field>
    <FormGrid>
      <FormCell><Field label="Username" required>
        <TextField testID="dav-form-user" accessibilityLabel="Username" value={user()} change={user.set} />
      </Field></FormCell>
      <FormCell><Field label={props.kind === 'nextcloud' ? 'App password' : 'Password or app password'} required={newLogin()}
        description={target ? newLogin() ? 'Enter the password for the new server or username.' : 'Leave blank to keep the saved password.' : undefined}>
        <TextField testID="dav-form-password" accessibilityLabel="Password" masked value={password()} change={password.set} />
      </Field></FormCell>
    </FormGrid>
    {props.kind === 'nextcloud' ? <Note>Create an app password in Nextcloud → Personal settings → Security.</Note> : null}
    <Field label="Sync">
      <Select label="Sync" value={minutes()} change={minutes.set} items={intervals} />
    </Field>
    {target ? <Note>A different server or username replaces these calendars and contacts with the new ones.</Note> : null}
    <FormFeedback error={error()} notice={notice()} />
    <FormActions>
      <Button testID="dav-form-save" label={target ? 'Save' : 'Connect'} loading={busy() === 'save'} disabled={!!busy()} press={save} />
      {target ? <Button label="Test connection" variant="outline" tone="neutral" loading={busy() === 'test'} disabled={!!busy()} press={test} /> : null}
      <Button label="Cancel" variant="ghost" tone="neutral" press={props.cancel} />
    </FormActions>
  </ServiceForm>
}
