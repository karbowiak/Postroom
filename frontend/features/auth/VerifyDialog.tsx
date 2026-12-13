// "Confirm it's you": the dialog that a sensitive change opens when the server asks for a recent
// proof of identity (state/verification.ts). The password, with a code while two-step sign-in is on,
// or a passkey where the host has WebAuthn and the account has one. Confirming lets the change go
// again; Cancel leaves it undone.
import { signal } from 'nsh'
import fingerprint from '../../assets/icons/fingerprint.svg'
import { authErrorMessage } from '../../state/session'
import { useWorkspace } from '../../state/workspace'
import { Alert, Button, Field, TextField } from '../../ui/controls'
import { Modal } from '../../ui/Modal'
import { getAssertion, passkeysSupported } from './passkey'

export function VerifyDialog() {
  const { api, queries, verification } = useWorkspace()
  // The same entry as Settings → Profile and Security (useProfile): two-step sign-in and passkeys.
  const profile = queries.query(() => verification.open() ? ['settings', 'account'] : false, () => api.get('/api/account'), { staleTime: 0 })
  const password = signal('')
  const code = signal('')
  const error = signal('')
  const busy = signal<'' | 'password' | 'passkey'>('')
  const twoStep = () => !!profile.data()?.totp.enabled
  const canPasskey = () => (verification.passkeys ?? passkeysSupported()) && (profile.data()?.passkeys.length ?? 0) > 0
  const description = () => (twoStep()
    ? 'Enter your password and a code from your authenticator app'
    : 'Enter your password') + (canPasskey() ? ', or use a passkey.' : '.') + ' This change needs a recent proof that it is you.'

  function clear() {
    password.set('')
    code.set('')
    error.set('')
    busy.set('')
  }
  function done() {
    clear()
    verification.confirmed()
  }
  function cancel() {
    if (busy()) return
    clear()
    verification.cancelled()
  }

  async function withPassword() {
    if (busy()) return
    if (!password()) { error.set('Enter your password.'); return }
    if (twoStep() && !code().trim()) { error.set('Enter the code from your authenticator app, or a recovery code.'); return }
    busy.set('password')
    error.set('')
    try {
      await api.post('/api/account/verify', { body: { password: password(), code: twoStep() ? code().trim() : undefined } })
      done()
    } catch (failure) {
      code.set('')
      busy.set('')
      error.set(authErrorMessage(failure, 'Could not confirm that it is you.'))
    }
  }

  async function withPasskey() {
    if (busy()) return
    busy.set('passkey')
    error.set('')
    try {
      const { challengeId, options } = await api.post('/api/account/verify/passkey/options')
      const response = await getAssertion(options)
      await api.post('/api/account/verify/passkey', { body: { challengeId, response } })
      done()
    } catch (failure) {
      busy.set('')
      error.set(authErrorMessage(failure, 'Could not confirm it with a passkey.'))
    }
  }

  return <Modal open={verification.open()} close={cancel} title="Confirm it's you" description={description()} width={420}
    testID="verify-dialog" dismissable={!busy()}
    footer={<>
      <Button testID="verify-cancel" label="Cancel" variant="ghost" tone="neutral" disabled={!!busy()} press={cancel} />
      <Button testID="verify-submit" label="Confirm" loading={busy() === 'password'} disabled={busy() === 'passkey'} press={() => void withPassword()} />
    </>}>
    {error() ? <Alert testID="verify-error" tone="error" title={error()} /> : null}
    <Field label="Password">
      <TextField testID="verify-password" accessibilityLabel="Password" masked autoComplete="current-password" autoFocus
        value={password()} change={password.set} submit={() => void withPassword()} />
    </Field>
    {twoStep() ? <Field label="Code" description="From your authenticator app, or a recovery code.">
      <TextField testID="verify-code" accessibilityLabel="Code" autoComplete="one-time-code" placeholder="123456"
        value={code()} change={code.set} submit={() => void withPassword()} />
    </Field> : null}
    {canPasskey() ? <Button testID="verify-passkey" label="Use a passkey" icon={fingerprint} variant="soft" tone="neutral"
      loading={busy() === 'passkey'} disabled={busy() === 'password'} press={() => void withPasskey()} /> : null}
  </Modal>
}
