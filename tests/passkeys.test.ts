import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { createInvitedTestUser } from './helpers/accounts'
import { authDb, listAccounts } from '../server/lib/accounts'
import { registrationResponseSchema, authenticationResponseSchema } from '../server/lib/passkey-schemas'
import { createInvite, registerUser, updateUser } from '../server/lib/users'
import {
  deletePasskey,
  passkeyLoginOptions,
  passkeyRegistrationOptions,
  registerPasskey,
  verifyPasskeyLogin,
} from '../server/lib/passkeys'
type CBORValue = Parameters<typeof isoCBOR.encode>[0]

/**
 * A software authenticator: a P-256 key pair answering WebAuthn ceremonies for http://localhost:3010,
 * the test PUBLIC_URL, the way a platform authenticator would.
 */
const origin = 'http://localhost:3010'
const b64 = (bytes: Uint8Array | Buffer) => Buffer.from(bytes).toString('base64url')
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest()
class SoftAuthenticator {
  readonly id = randomBytes(16)
  private readonly keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  private counter = 0
  constructor(readonly userHandle: string) {}

  private coseKey() {
    const jwk = this.keys.publicKey.export({ format: 'jwk' })
    return isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    )
  }
  private authData(flags: number, attested?: Buffer) {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(++this.counter)
    return Buffer.concat([sha256('localhost'), Buffer.from([flags]), count, attested || Buffer.alloc(0)])
  }
  register(challenge: string): RegistrationResponseJSON {
    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }),
    )
    const length = Buffer.alloc(2)
    length.writeUInt16BE(this.id.length)
    const attested = Buffer.concat([Buffer.alloc(16), length, this.id, Buffer.from(this.coseKey())])
    // User present, user verified, attested credential data included.
    const attestation = isoCBOR.encode(
      new Map<string, CBORValue>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', this.authData(0x45, attested)],
      ]),
    )
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        attestationObject: b64(attestation),
        transports: ['internal'],
      },
    }
  }
  assert(challenge: string, key: KeyObject = this.keys.privateKey): AuthenticationResponseJSON {
    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
    )
    const data = this.authData(0x05)
    const signature = sign('sha256', Buffer.concat([data, sha256(clientData)]), key)
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(data),
        signature: b64(signature),
        userHandle: b64(Buffer.from(this.userHandle)),
      },
    }
  }
}

let fixture: string
const password = 'correct horse battery'
beforeEach(async () => {
  fixture = (await listAccounts())[0]!.id
  await authDb().prepare('DELETE FROM accounts WHERE id<>?').run(fixture)
})
async function enrolled() {
  const account = await createInvitedTestUser(fixture, {
    email: 'keys@example.test',
    password,
    name: 'Keys',
  })
  const device = new SoftAuthenticator(account.id)
  const { challengeId, options } = await passkeyRegistrationOptions(account)
  expect(options.rp.id).toBe('localhost')
  expect(options.authenticatorSelection?.residentKey).toBe('required')
  await registerPasskey(account.id, challengeId, device.register(options.challenge), 'Laptop')
  return { account, device }
}

describe('passkeys', () => {
  it('validates credential envelopes before verification and preserves browser extensions', () => {
    const device = new SoftAuthenticator('fixture')
    const registration = device.register('challenge')
    expect(registrationResponseSchema.parse(registration)).toEqual(registration)
    const authentication = device.assert('challenge')
    expect(authenticationResponseSchema.parse(authentication)).toEqual(authentication)
    expect(registrationResponseSchema.safeParse({ id: registration.id }).success).toBe(false)
    expect(
      authenticationResponseSchema.safeParse({ ...authentication, response: { signature: 42 } }).success,
    ).toBe(false)
    const extended = {
      ...registration,
      clientExtensionResults: { credProps: { rk: true }, futureExtension: { enabled: true } },
    }
    expect(registrationResponseSchema.parse(extended).clientExtensionResults).toEqual(
      extended.clientExtensionResults,
    )
  })
  it('register, then sign in without an email and advance the counter', async () => {
    const { account, device } = await enrolled()
    const { challengeId, options } = await passkeyLoginOptions()
    expect(options.allowCredentials ?? []).toEqual([])
    expect((await verifyPasskeyLogin(challengeId, device.assert(options.challenge))).id).toBe(account.id)
    const stored = await authDb()
      .prepare('SELECT name,counter,last_used_at FROM passkeys WHERE account_id=?')
      .one<{ name: string; counter: number; last_used_at: number | null }>(account.id)
    expect(stored).toMatchObject({ name: 'Laptop', counter: 2 })
    expect(stored.last_used_at).not.toBeNull()
  })
  it('answers each challenge once', async () => {
    const { device } = await enrolled()
    const { challengeId, options } = await passkeyLoginOptions()
    await verifyPasskeyLogin(challengeId, device.assert(options.challenge))
    await expect(verifyPasskeyLogin(challengeId, device.assert(options.challenge))).rejects.toThrow(/expired/)
  })
  it('refuses a wrong signature, an unknown key, a removed key and a disabled account', async () => {
    const { account, device } = await enrolled()
    const stranger = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    let login = await passkeyLoginOptions()
    await expect(
      verifyPasskeyLogin(login.challengeId, device.assert(login.options.challenge, stranger)),
    ).rejects.toThrow(/could not be verified/)
    login = await passkeyLoginOptions()
    await expect(
      verifyPasskeyLogin(
        login.challengeId,
        new SoftAuthenticator(account.id).assert(login.options.challenge),
      ),
    ).rejects.toThrow(/not registered/)
    const admin = await registerUser({
      email: 'admin@example.test',
      password,
      name: '',
      invite: (await createInvite(fixture, { role: 'admin', days: 1 })).token,
    })
    await updateUser(admin.id, account.id, { disabled: true })
    login = await passkeyLoginOptions()
    await expect(
      verifyPasskeyLogin(login.challengeId, device.assert(login.options.challenge)),
    ).rejects.toThrow(/disabled/)
    await updateUser(admin.id, account.id, { disabled: false })
    expect(await deletePasskey(account.id, b64(device.id))).toBe(1)
    login = await passkeyLoginOptions()
    await expect(
      verifyPasskeyLogin(login.challengeId, device.assert(login.options.challenge)),
    ).rejects.toThrow(/not registered/)
  })
  it('refuses a registration answered for another challenge', async () => {
    const account = await registerUser({
      email: 'keys@example.test',
      password,
      name: '',
      invite: (await createInvite(fixture, { role: 'user', days: 1 })).token,
    })
    const { challengeId } = await passkeyRegistrationOptions(account)
    await expect(
      registerPasskey(
        account.id,
        challengeId,
        new SoftAuthenticator(account.id).register('not-the-challenge'),
        '',
      ),
    ).rejects.toThrow(/could not be verified/)
  })
})
