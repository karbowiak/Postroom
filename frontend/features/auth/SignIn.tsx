// Sign in, the reference's pages/login.vue: password, the second step (an authenticator or recovery
// code), a reset link from an administrator, an invite or open sign-up, and passkeys where the host
// has WebAuthn (the web only; features/auth/passkey.ts). A native host in API mode asks for the
// server first (features/auth/server.ts). Every step is one card over the reference's aurora; on a
// phone the form fills the screen inside the safe areas.
import { colorScheme, Scroll, View } from 'nsh'
import { Text } from '../../ui/text'
import type { InputRef } from 'nsh/types'
import fingerprint from '../../assets/icons/fingerprint.svg'
import type { Session } from '../../state/session'
import { Alert, Button, ColorModeButton, Field, TextField } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { Enter, riseIn } from '../../ui/motion'
import { Icon } from '../../ui/primitives'
import { WindowBar } from '../../shell/titleBar'
import { elevation, focusRing, glowImage, isPhone, tokenColor } from '../../ui/theme'
import { serverUrl } from './server'
import { createSignInState } from './state'
export type { AuthStep } from './state'

/** The reference's .brand: the mark in an accent tile, then the name. */
function Brand() {
  return <View class="flex-row items-center gap-2.5" accessible accessibilityLabel="Postroom">
    <View class="w-7 h-7 rounded-[8px] items-center justify-center" style={{
      backgroundImage: `linear-gradient(135deg, ${tokenColor('primary')}, color-mix(in oklab, ${tokenColor('primary')} 60%, #0ea5e9))`,
      boxShadow: `0 4px 14px -4px ${tokenColor('primary')}`,
    }}>
      <Icon src={icon.mail} size={16} color="#ffffff" />
    </View>
    <Text class="text-heading font-semibold tracking-[-0.02em] text-foreground-strong">Postroom</Text>
  </View>
}

export interface SignInProps {
  session: Session
  /** Ask for the server before signing in (API mode on a native host). */
  askServer?: boolean
  /** Whether to offer passkeys (default: when the host has WebAuthn). */
  passkeys?: boolean
}

export function SignIn(props: SignInProps) {
  const auth = createSignInState(props)
  const {
    step, options, invite, reset, server, name, email, password, confirm, code, setupCode, resetLink,
    pending, error, notice, noticeTone, passkeys,
    show, submit, passkeySignIn, backToSignIn, toggleColorMode,
    heading, subtitle, submitLabel, submitDisabled,
  } = auth
  let emailRef: InputRef | undefined
  let passwordRef: InputRef | undefined
  let confirmRef: InputRef | undefined
  let setupRef: InputRef | undefined

  const authFieldProps = { class: 'min-h-11 px-3', inputClass: 'min-h-10', autoCapitalize: 'none' as const, autoCorrect: false, submitBehavior: 'submit' as const }

  // Each step's fields. A branch reads `step()` only, so typing does not rebuild the inputs.
  const fields = () => {
    const current = step()
    if (current === 'server') return <Field label="Postroom server"
      description="The address you open Postroom at in a browser, not your mail server's. A server on this computer: 127.0.0.1:3210.">
      <TextField {...authFieldProps} testID="signin-server" value={server()} change={server.set} autoComplete="url" keyboardType="url"
        placeholder="postroom.example.com" autoFocus returnKeyType="go" submit={submit} />
    </Field>
    if (current === 'second-factor') return <Field label="Code">
      <TextField {...authFieldProps} testID="signin-code" value={code()} change={code.set} autoComplete="one-time-code" placeholder="123456" autoFocus returnKeyType="go" submit={submit} />
    </Field>
    if (current === 'forgot') return <Field label="Reset link">
      <TextField {...authFieldProps} testID="signin-reset-link" value={resetLink()} change={resetLink.set} autoComplete="url" keyboardType="url"
        placeholder="https://…/login?reset=…" autoFocus returnKeyType="go" submit={submit} />
    </Field>
    const creating = current === 'register' || current === 'reset'
    // The first account needs the code the server printed in its log.
    const setup = current === 'register' && !!options()?.setup
    return <View class="gap-[18px]">
      {current === 'register' ? <Field label="Name">
        <TextField {...authFieldProps} testID="signin-name" value={name()} change={name.set} autoComplete="name" autoFocus returnKeyType="next"
          submit={() => emailRef ? emailRef.focus() : submit()} />
      </Field> : null}
      <Field label="Email">
        <TextField {...authFieldProps} ref={ref => emailRef = ref} testID="signin-email" value={email()} change={email.set} autoComplete={creating ? 'email' : 'username'} keyboardType="email-address"
          placeholder="you@example.com" autoFocus={current === 'signin'} returnKeyType="next"
          readonly={current === 'reset' || (current === 'register' && !!invite()?.email)}
          submit={() => passwordRef ? passwordRef.focus() : submit()} />
      </Field>
      <Field label={current === 'reset' ? 'New password' : 'Password'} description={creating ? 'At least 10 characters. A passphrase works well.' : undefined}>
        <TextField {...authFieldProps} ref={ref => passwordRef = ref} testID="signin-password" value={password()} change={password.set} masked
          autoComplete={creating ? 'new-password' : 'current-password'} autoFocus={current === 'reset'}
          returnKeyType={current === 'reset' || setup ? 'next' : 'go'}
          submit={current === 'reset' ? () => confirmRef ? confirmRef.focus() : submit()
            : setup ? () => setupRef ? setupRef.focus() : submit() : submit} />
      </Field>
      {setup ? <Field label="Setup code" description="The server prints it in its log when it starts without users, in a line that starts with “setup”.">
        <TextField {...authFieldProps} ref={ref => setupRef = ref} testID="signin-setup-code" value={setupCode()} change={setupCode.set}
          autoComplete="one-time-code" placeholder="XXXX-XXXX-XXXX" returnKeyType="go" submit={submit} />
      </Field> : null}
      {current === 'reset' ? <Field label="Repeat new password">
        <TextField {...authFieldProps} ref={ref => confirmRef = ref} testID="signin-confirm" value={confirm()} change={confirm.set} masked autoComplete="new-password" returnKeyType="go" submit={submit} />
      </Field> : null}
    </View>
  }

  const alternatives = () => {
    const current = step()
    return <View class="items-center gap-1">
      {current === 'signin' && passkeys ? <Button testID="signin-passkey" label="Sign in with a passkey" icon={fingerprint} variant="soft" tone="neutral"
        size="lg" class="w-full min-h-11 mb-1.5" disabled={pending()} press={passkeySignIn} /> : null}
      {current === 'signin' ? <Button testID="signin-forgot" label="Forgot password?" variant="link" tone="neutral" press={() => show('forgot')} /> : null}
      {current === 'signin' && options()?.signup ? <Button testID="signin-register" label="Create an account" variant="link" tone="neutral" press={() => show('register')} /> : null}
      {current !== 'signin' && current !== 'server' && !options()?.setup ? <Button testID="signin-back" label="Back to sign in" variant="link" tone="neutral"
        press={backToSignIn} /> : null}
      {props.askServer && current !== 'server' ? <View class="flex-row items-center gap-1 mt-1">
        <Text testID="signin-server-name" class="text-meta text-muted-foreground">{serverUrl().replace(/^https?:\/\//, '')}</Text>
        <Button testID="signin-change-server" label="Change server" variant="link" tone="neutral" size="xs" press={() => show('server')} />
      </View> : null}
    </View>
  }

  const phone = () => isPhone()
  return <View testID="signin" class="flex-1 bg-background text-foreground font-sans" style={{ backgroundImage: glowImage(60) }}>
    <Scroll class="flex-1" keyboardDismissMode="interactive"
      contentClass={'grow items-center pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] '
        + (phone() ? 'justify-start' : 'justify-center py-10 px-6')}>
      <Enter motion={riseIn} class={phone() ? 'w-full px-6 pt-14 pb-8' : 'w-full max-w-[390px]'}>
        <View role="group" accessibilityLabel={heading()}
          class={'gap-[22px] ' + (phone() ? '' : 'px-[34px] py-9 rounded-[20px] border border-border bg-card ' + elevation.floating())}>
          <Brand />
          <View class="gap-2">
            <Text testID="signin-heading" role="header" class="text-display font-semibold tracking-[-0.02em] text-foreground-strong">{heading()}</Text>
            <Text testID="signin-subtitle" class="text-body leading-[1.7] text-muted-foreground">{subtitle()}</Text>
          </View>
          {fields()}
          {notice() && !error() ? <Alert testID="signin-notice" title={notice()} tone={noticeTone()} /> : null}
          {error() ? <Alert testID="signin-error" title={error()} tone="error" /> : null}
          <Button testID="signin-submit" label={submitLabel()} trailingIcon={icon.arrowRight} size="lg" class={'w-full min-h-11 ' + focusRing}
            loading={pending()} disabled={submitDisabled()} press={() => void submit()} />
          {alternatives()}
        </View>
      </Enter>
    </Scroll>
    {/* The window's title bar on the desktops (it drags the window and clears the window controls), with the color mode at its end. */}
    <View class="absolute left-0 right-0 top-0 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)]" style={{ pointerEvents: 'box-none' }}>
      <WindowBar inner="justify-end px-3"><ColorModeButton testID="signin-color-mode" press={toggleColorMode} /></WindowBar>
    </View>
  </View>
}

/** While the session check runs: the page's color and the mark, nothing to read. */
export function SignInSplash() {
  return <View testID="session-checking" accessibilityLabel="Checking your session" accessible class="flex-1 items-center justify-center bg-background">
    <View class="w-10 h-10 rounded-[12px] items-center justify-center opacity-80" style={{
      backgroundImage: `linear-gradient(135deg, ${tokenColor('primary')}, color-mix(in oklab, ${tokenColor('primary')} 60%, #0ea5e9))`,
    }}>
      <Icon src={icon.mail} size={20} color="#ffffff" />
    </View>
  </View>
}
