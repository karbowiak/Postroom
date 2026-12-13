// Security: the reference's SecuritySettings (password, two-step sign-in, passkeys) and
// SessionSettings (signed-in browsers, this browser).
import { signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import laptop from '../../../assets/icons/laptop.svg'
import tablet from '../../../assets/icons/tablet.svg'
import { dateTime, relativeTime } from '../../../data/format'
import { createCredential, passkeysSupported } from '../../auth/passkey'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Badge, Button, Field, TextField } from '../../../ui/controls'
import { Icon } from '../../../ui/primitives'
import { tokenColor } from '../../../ui/theme'
import { si } from '../icons'
import { parseQrSvg, QrCode } from './qr'
import { LoadError, Note, RowActions, SettingsGroup, SettingsRow, useSettingsAction } from '../kit'
import { useProfile } from './ProfileSection'

/** "Safari on iPhone" from a user-agent string, the reference's describeUserAgent. */
export function describeUserAgent(agent: string) {
  const browsers: [RegExp, string][] = [[/Edg\//, 'Edge'], [/OPR\/|Opera/, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\/|CriOS\//, 'Chrome'], [/Safari\//, 'Safari']]
  const devices: [RegExp, string, typeof laptop][] = [
    [/iPhone/, 'iPhone', si.smartphone], [/iPad/, 'iPad', tablet], [/Android/, 'Android', si.smartphone],
    [/Mac OS X|Macintosh|macOS/, 'macOS', laptop], [/Windows/, 'Windows', laptop], [/Linux/, 'Linux', laptop],
  ]
  const browser = browsers.find(([pattern]) => pattern.test(agent))?.[1]
  const device = devices.find(([pattern]) => pattern.test(agent))
  const icon = device?.[2] || si.monitor
  const system = device?.[1] || null
  if (!browser && !device) return { label: agent ? 'Unknown browser' : 'Script or API client', icon, system }
  return { label: [browser || 'Browser', system].filter(Boolean).join(' on '), icon, system }
}

/** A row in a padded group's list: icon, copy, actions, with lines between rows. */
function ListRow(props: { first: boolean; children?: any; testID?: string }) {
  return <View testID={props.testID} class={'flex-row items-center gap-2.5 min-h-[52px] py-1.5 ' + (props.first ? '' : 'border-t border-border')}>{props.children}</View>
}

function SecuritySettings() {
  const { api, toasts, queries } = useWorkspace()
  const profile = useProfile()
  const { busy, error, act } = useSettingsAction(() => profile.refetch())
  const p = () => profile.data()

  // Password
  const current = signal('')
  const next = signal('')
  const repeat = signal('')
  const mismatch = () => !!repeat() && next() !== repeat()
  const savePassword = () => act('password', async () => {
    await api.put('/api/account/password', { body: { current: current() || undefined, password: next() } })
    current.set(''); next.set(''); repeat.set('')
    await queries.invalidate(['auth', 'session'])
    toasts.notify({ title: 'Password changed', description: 'Other browsers were signed out.', tone: 'success' })
  }, 'Could not save the password.')

  // Authenticator app
  const setup = signal<{ secret: string; qr: string; uri: string } | null>(null)
  const setupCode = signal('')
  const codes = signal<string[]>([])
  const confirmOpen = signal<'' | 'disable' | 'codes'>('')
  const confirmPassword = signal('')
  const confirmCode = signal('')
  const beginTotp = () => act('totp', async () => {
    setup.set(await api.post('/api/account/totp/setup'))
    setupCode.set('')
  }, 'Could not start setup.')
  const enableTotp = () => act('totp', async () => {
    const result = await api.post('/api/account/totp/enable', { body: { code: setupCode() } })
    setup.set(null)
    codes.set(result.recoveryCodes)
  }, 'That code did not match.')
  const confirmed = () => act('confirm', async () => {
    const body = { password: confirmPassword() || undefined, code: confirmCode() || undefined }
    if (confirmOpen() === 'disable') {
      await api.post('/api/account/totp/disable', { body })
      toasts.notify({ title: 'Two-step sign-in turned off' })
    } else {
      codes.set((await api.post('/api/account/recovery-codes', { body })).recoveryCodes)
    }
    confirmOpen.set(''); confirmPassword.set(''); confirmCode.set('')
  }, 'Could not confirm it is you.')
  const copyCodes = () => toasts.copyText(`Postroom recovery codes for ${p()?.email}\n\n${codes().join('\n')}\n`,
    { title: 'Recovery codes copied', description: 'Paste them somewhere safe.' })

  // Passkeys
  const passkeyName = signal('')
  const renamingId = signal('')
  const renamingName = signal('')
  // The browser's WebAuthn makes it (features/auth/passkey.ts); native hosts have none yet.
  const canAddPasskey = passkeysSupported()
  const addPasskey = () => act('add-passkey', async () => {
    const challenge = await api.post('/api/account/passkeys/options')
    const response = await createCredential(challenge.options)
    const name = passkeyName().trim()
    await api.post('/api/account/passkeys', { body: { challengeId: challenge.challengeId, response, name } })
    passkeyName.set('')
    toasts.notify({ title: 'Passkey added', tone: 'success' })
  }, 'Could not add the passkey.')
  const renamePasskey = () => act('rename', async () => {
    await api.patch('/api/account/passkeys/{id}', { params: { id: renamingId() }, body: { name: renamingName() } })
    renamingId.set('')
  }, 'Could not rename the passkey.')
  const removePasskey = (id: string) => act(`remove:${id}`, () => api.delete('/api/account/passkeys/{id}', { params: { id } }), 'Could not remove the passkey.')

  return <View class="gap-4">
    {error() ? <Alert testID="security-error" tone="error" title={error()} /> : null}
    <SettingsGroup title="Password" testID="security-password">
      <SettingsRow title="Current password" description={p()?.passwordChangedAt ? `Last changed ${dateTime(p()!.passwordChangedAt)}.` : undefined}>
        <TextField testID="password-current" accessibilityLabel="Current password" masked class="w-full tablet:w-[320px]" value={current()} change={current.set} />
      </SettingsRow>
      <SettingsRow title="New password" description="At least 10 characters. A passphrase works well.">
        <TextField testID="password-new" accessibilityLabel="New password" masked class="w-full tablet:w-[320px]" value={next()} change={next.set} />
      </SettingsRow>
      <SettingsRow title="Repeat new password" error={mismatch() ? 'The passwords differ.' : undefined}>
        <TextField testID="password-repeat" accessibilityLabel="Repeat new password" masked class="w-full tablet:w-[320px]" value={repeat()} change={repeat.set} submit={savePassword} />
      </SettingsRow>
      <RowActions>
        <Button testID="password-save" label="Change password" loading={busy() === 'password'} disabled={!next() || next() !== repeat()} press={savePassword} />
      </RowActions>
    </SettingsGroup>

    <SettingsGroup title="Two-step sign-in" padded={!!confirmOpen() || !!setup() || codes().length > 0} testID="security-totp">
      {codes().length ? <View class="gap-3">
        <Alert tone="warning" icon={si['life-buoy']} title="Save your recovery codes" description="Each code signs you in once if your phone is unavailable. They are shown only now." />
        <View class="flex-row flex-wrap gap-x-4 gap-y-1.5">
          {codes().map(code => <Text class="w-[150px] font-mono text-body text-foreground-strong">{code}</Text>)}
        </View>
        <View class="flex-row gap-2">
          <Button label="Copy" icon={si.copy} variant="soft" press={() => void copyCodes()} />
          <Button label="I saved them" variant="ghost" tone="neutral" press={() => codes.set([])} />
        </View>
      </View> : setup() ? <View class="gap-3">
        <Note>Scan this with an authenticator app (1Password, Bitwarden, Google Authenticator, Aegis…), then enter the code it shows.</Note>
        <View class="flex-row flex-wrap gap-5 items-start">
          <View testID="totp-qr" role="image" accessibilityLabel="QR code for your authenticator app" class="w-[168px] h-[168px] rounded-[12px] bg-white border border-border items-center justify-center p-2">
            {(() => {
              const qr = parseQrSvg(setup()!.qr)
              return qr
                ? <QrCode testID="totp-qr-code" modules={qr} size={150} />
                : <>
                  <Icon src={si['key-round']} size={28} />
                  <Text class="mt-2 text-meta text-center text-muted-foreground">Enter the key by hand</Text>
                </>
            })()}
          </View>
          <View class="flex-1 min-w-[220px] gap-3">
            <Field label="Or enter this key">
              <Text class="font-mono text-small text-foreground-strong">{setup()!.secret.match(/.{1,4}/g)?.join(' ') ?? ''}</Text>
            </Field>
            <Field label="Code from the app">
              <TextField testID="totp-code" accessibilityLabel="Code from the app" placeholder="123456" value={setupCode()} change={setupCode.set} submit={enableTotp} />
            </Field>
            <View class="flex-row gap-2">
              <Button testID="totp-enable" label="Turn on" loading={busy() === 'totp'} press={enableTotp} />
              <Button label="Cancel" variant="ghost" tone="neutral" press={() => setup.set(null)} />
            </View>
          </View>
        </View>
      </View> : <SettingsRow title="Authenticator app"
        description={p()?.totp.enabled
          ? `On since ${dateTime(p()!.totp.enabledAt)} · ${p()!.totp.recoveryCodesLeft} recovery codes left`
          : 'After your password, ask for a code from your phone. Passkeys skip this step.'}>
        {p()?.totp.enabled ? <View class="flex-row flex-wrap gap-2">
          <Button testID="totp-codes" label="New recovery codes" variant="soft" tone="neutral" press={() => confirmOpen.set('codes')} />
          <Button testID="totp-off" label="Turn off" variant="soft" tone="error" press={() => confirmOpen.set('disable')} />
        </View> : <Button testID="totp-setup" label="Set up" variant="soft" loading={busy() === 'totp'} press={beginTotp} />}
      </SettingsRow>}
      {confirmOpen() ? <View class="gap-3 pt-3 border-t border-border">
        <Note>{confirmOpen() === 'disable' ? 'Confirm to turn off two-step sign-in.' : 'Confirm to replace your recovery codes. The old ones stop working.'}</Note>
        <View class="flex-row flex-wrap gap-3">
          <Field label="Password" class="flex-1 min-w-[180px]">
            <TextField testID="confirm-password" accessibilityLabel="Password" masked value={confirmPassword()} change={confirmPassword.set} submit={confirmed} />
          </Field>
          <Field label="or a code" class="flex-1 min-w-[180px]">
            <TextField testID="confirm-code" accessibilityLabel="or a code" value={confirmCode()} change={confirmCode.set} submit={confirmed} />
          </Field>
        </View>
        <View class="flex-row gap-2">
          <Button testID="confirm-submit" label="Confirm" tone={confirmOpen() === 'disable' ? 'error' : 'primary'} loading={busy() === 'confirm'}
            disabled={!confirmPassword() && !confirmCode()} press={confirmed} />
          <Button label="Cancel" variant="ghost" tone="neutral" press={() => confirmOpen.set('')} />
        </View>
      </View> : null}
    </SettingsGroup>

    <SettingsGroup title="Passkeys" padded testID="security-passkeys">
      <Note>Sign in with Face ID, Touch ID, Windows Hello or a security key, without typing a password or a code.</Note>
      {p()?.passkeys.length ? <View>
        {p()!.passkeys.map((key, i) => <ListRow first={i === 0}>
          <Icon src={si.fingerprint} size={17} color={tokenColor('primary')} />
          {renamingId() === key.id ? <View class="flex-1 flex-row items-center gap-2">
            <TextField testID="passkey-rename" accessibilityLabel="Passkey name" class="flex-1" value={renamingName()} change={renamingName.set} submit={renamePasskey} />
            <Button label="Save" size="sm" loading={busy() === 'rename'} press={renamePasskey} />
            <Button label="Cancel" size="sm" variant="ghost" tone="neutral" press={() => renamingId.set('')} />
          </View> : <>
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-small font-semibold text-foreground-strong truncate">{key.name}</Text>
              <Text class="text-meta text-muted-foreground">{`${key.synced ? 'Synced passkey' : 'This device only'} · added ${dateTime(key.createdAt)}`
                + (key.lastUsedAt ? ` · last used ${dateTime(key.lastUsedAt)}` : '')}</Text>
            </View>
            <Button icon={si.pencil} size="sm" variant="ghost" tone="neutral" accessibilityLabel={`Rename ${key.name}`}
              press={() => { renamingName.set(key.name); renamingId.set(key.id) }} />
            <Button icon={si['trash-2']} size="sm" variant="ghost" tone="error" accessibilityLabel={`Remove ${key.name}`}
              loading={busy() === `remove:${key.id}`} press={() => removePasskey(key.id)} />
          </>}
        </ListRow>)}
      </View> : null}
      <View class="border-t border-border pt-3 gap-3 tablet:flex-row tablet:items-center">
        <View class="flex-1 gap-0.5">
          <Text class="text-body font-semibold text-foreground-strong">New passkey</Text>
          <Text class="text-meta text-muted-foreground">Name it after the device, or leave it blank.</Text>
        </View>
        <View class="flex-row flex-wrap gap-2 justify-end">
          <TextField accessibilityLabel="Passkey name (optional)" placeholder="e.g. MacBook" class="w-[220px]" value={passkeyName()} change={passkeyName.set} />
          <Button testID="passkey-add" label="Add a passkey" icon={si.plus} variant="soft" disabled={!canAddPasskey}
            loading={busy() === 'add-passkey'} press={() => void addPasskey()} />
        </View>
      </View>
      {canAddPasskey ? null : <Note>This app does not support passkeys yet. Add them from Postroom in a browser.</Note>}
    </SettingsGroup>
  </View>
}

function SessionSettings() {
  const { api, toasts, now } = useWorkspace()
  const profile = useProfile()
  const { queries, signOut } = useWorkspace()
  const sessions = queries.query(() => ['settings', 'sessions'], () => api.get('/api/account/sessions'), { staleTime: 0 })
  const { busy, error, act } = useSettingsAction(() => sessions.refetch())
  const endSession = (id: string) => act(`session:${id}`, () => api.delete('/api/account/sessions/{id}', { params: { id } }), 'Could not sign out that session.')
  const endOthers = () => act('sessions', async () => {
    const { ended } = await api.post('/api/account/sessions/others')
    toasts.notify({ title: ended === 1 ? 'Signed out 1 other session' : `Signed out ${ended} other sessions` })
  }, 'Could not sign out the other sessions.')

  return <View class="gap-4">
    {error() ? <Alert tone="error" title={error()} /> : null}
    {sessions.error() && !sessions.data() ? <LoadError title="Signed-in browsers could not be loaded" error={sessions.error()} retry={() => void sessions.refetch()} /> : null}
    <SettingsGroup title="Signed-in browsers" padded testID="security-sessions">
      <View>
        {(sessions.data() ?? []).map((item, i) => {
          const agent = describeUserAgent(item.userAgent)
          return <ListRow first={i === 0} testID={'session-' + item.id}>
            <Icon src={agent.icon} size={17} />
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-2">
                <Text class="text-small font-semibold text-foreground-strong truncate">{agent.label}</Text>
                {item.current ? <Badge label="This browser" tone="primary" /> : null}
              </View>
              <Text class="text-meta text-muted-foreground">{(item.lastSeenAt ? `Active ${relativeTime(item.lastSeenAt, now())}` : 'Activity not recorded')
                + (item.createdAt ? ` · signed in ${relativeTime(item.createdAt, now())}` : '') + ` · expires ${relativeTime(item.expiresAt, now())}`}</Text>
            </View>
            {item.current ? null : <Button testID={'session-end-' + item.id} label="Sign out" size="sm" variant="ghost" tone="neutral"
              loading={busy() === `session:${item.id}`} press={() => endSession(item.id)} />}
          </ListRow>
        })}
      </View>
      {(sessions.data()?.length ?? 0) > 1 ? <View class="flex-row">
        <Button testID="sessions-end-others" label="Sign out everywhere else" icon={si['log-out']} variant="soft" tone="neutral"
          loading={busy() === 'sessions'} press={endOthers} />
      </View> : null}
    </SettingsGroup>
    <SettingsGroup title="This browser">
      <SettingsRow title={profile.data()?.email ?? ''} description="Signed in to Postroom on this browser.">
        <Button label="Sign out" icon={si['log-out']} variant="soft" tone="neutral"
          press={() => void signOut()} />
      </SettingsRow>
    </SettingsGroup>
  </View>
}

export function SecuritySection() {
  return <View testID="settings-section-security" class="gap-4">
    <SecuritySettings />
    <SessionSettings />
  </View>
}
