// Passkey sign-in and enrollment, the reference's @simplewebauthn startAuthentication and
// startRegistration, over the browser's own WebAuthn (navigator.credentials). Only the web host has it: nsh 0.8.1 has no passkey or
// platform-authenticator API on macOS, Windows, Linux, iOS or Android, so the native hosts hide the
// button. GET /api/auth/options does not say whether the server has passkeys; a server without them
// answers POST /api/auth/passkey/options with 503 and its message shows under the form.
import { platform } from 'nsh'
import type { Schemas } from '../../api/client'

type Options = Schemas['AuthenticationOptions']
type Assertion = Schemas['AssertionCredential']
type Registration = Schemas['RegistrationOptions']
type Attestation = Schemas['RegistrationCredential']
type Credentials = { get: (options: unknown) => Promise<any>; create: (options: unknown) => Promise<any> }

/** The WebAuthn API of a browser, when the host is one. */
function webAuthn(): Credentials | null {
  if (platform.os !== 'web') return null
  const scope = globalThis as { PublicKeyCredential?: unknown; navigator?: { credentials?: Partial<Credentials> } }
  const credentials = scope.navigator?.credentials
  return typeof scope.PublicKeyCredential === 'function' && typeof credentials?.get === 'function' && typeof credentials.create === 'function'
    ? { get: options => credentials.get!(options), create: options => credentials.create!(options) } : null
}

/** Whether this host can sign in with a passkey. */
export const passkeysSupported = () => webAuthn() !== null

function fromBase64Url(text: string) {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

function toBase64Url(buffer: ArrayBuffer | null | undefined) {
  if (!buffer) return ''
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Asks the browser for an assertion; throws "cancelled" when the user stops it. */
export async function getAssertion(options: Options): Promise<Assertion> {
  const api = webAuthn()
  if (!api) throw new Error('Passkeys are not available here.')
  let credential: any
  try {
    credential = await api.get({
      publicKey: {
        challenge: fromBase64Url(options.challenge),
        rpId: options.rpId,
        timeout: options.timeout ?? undefined,
        userVerification: options.userVerification,
        allowCredentials: options.allowCredentials.map(item => ({ ...item, id: fromBase64Url((item as { id: string }).id) })),
      },
    })
  } catch {
    throw new Error('Passkey sign-in was cancelled.')
  }
  if (!credential) throw new Error('Passkey sign-in was cancelled.')
  return {
    id: credential.id, rawId: toBase64Url(credential.rawId), type: 'public-key',
    authenticatorAttachment: credential.authenticatorAttachment ?? null,
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    response: {
      clientDataJSON: toBase64Url(credential.response.clientDataJSON),
      authenticatorData: toBase64Url(credential.response.authenticatorData),
      signature: toBase64Url(credential.response.signature),
      userHandle: toBase64Url(credential.response.userHandle),
    },
  } as Assertion
}

/**
 * Asks the browser to make a passkey for the signed-in account (POST /api/account/passkeys/options
 * gives `options`); throws "cancelled" when the user stops it. The binary fields go to the browser as
 * bytes and come back base64url, as the backend's RegistrationCredential reads them.
 */
export async function createCredential(options: Registration): Promise<Attestation> {
  const api = webAuthn()
  if (!api) throw new Error('Passkeys are not available here.')
  let credential: any
  try {
    credential = await api.create({
      publicKey: {
        ...options,
        challenge: fromBase64Url(options.challenge),
        timeout: options.timeout ?? undefined,
        user: { ...options.user, id: fromBase64Url(options.user.id) },
        excludeCredentials: options.excludeCredentials.map(item => ({ ...item, id: fromBase64Url((item as { id: string }).id) })),
      },
    })
  } catch {
    throw new Error('Adding the passkey was cancelled.')
  }
  if (!credential) throw new Error('Adding the passkey was cancelled.')
  const response = credential.response
  return {
    id: credential.id, rawId: toBase64Url(credential.rawId), type: 'public-key',
    authenticatorAttachment: credential.authenticatorAttachment ?? null,
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      attestationObject: toBase64Url(response.attestationObject),
      transports: response.getTransports?.() ?? null,
    },
  } as Attestation
}
