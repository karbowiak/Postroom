import { randomBytes } from 'node:crypto'
import { createError } from 'h3'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { authDb, digest, type Account } from './accounts'
import { publicUrl } from './config'

/**
 * Passkeys (WebAuthn). They are discoverable credentials, so sign-in needs no email: the browser
 * offers the passkeys it holds for this site. A passkey verifies the user on the device, so it
 * stands in for both the password and the second factor.
 */
const rpID = () => new URL(publicUrl).hostname
const origin = () => new URL(publicUrl).origin
const lifetime = 5 * 60_000

async function storeChallenge(
  kind: 'passkey-register' | 'passkey-login',
  challenge: string,
  accountId?: string,
) {
  const id = randomBytes(24).toString('base64url')
  await authDb()
    .prepare('INSERT INTO auth_challenges(id,kind,account_id,challenge,expires_at) VALUES(?,?,?,?,?)')
    .run(digest(id), kind, accountId ?? null, challenge, Date.now() + lifetime)
  return id
}
/** Each challenge answers exactly once. */
async function takeChallenge(kind: string, id: string, accountId?: string) {
  const row = await authDb()
    .prepare(
      `DELETE FROM auth_challenges WHERE id=? AND kind=? AND expires_at>? AND (?::uuid IS NULL OR account_id=?::uuid)
    RETURNING challenge`,
    )
    .get<{ challenge: string }>(digest(id), kind, Date.now(), accountId ?? null, accountId ?? null)
  if (!row) throw createError({ statusCode: 400, message: 'This passkey request expired. Try again.' })
  return row.challenge
}

export async function passkeyRegistrationOptions(account: Account & { name?: string }) {
  const existing = await authDb()
    .prepare('SELECT id,transports FROM passkeys WHERE account_id=?')
    .all<{ id: string; transports: string }>(account.id)
  const options = await generateRegistrationOptions({
    rpName: 'Postroom',
    rpID: rpID(),
    userName: account.email,
    userDisplayName: account.name || account.email,
    userID: new TextEncoder().encode(account.id),
    attestationType: 'none',
    excludeCredentials: existing.map(key => ({
      id: key.id,
      transports: key.transports ? (key.transports.split(',') as AuthenticatorTransportFuture[]) : undefined,
    })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
  })
  return { challengeId: await storeChallenge('passkey-register', options.challenge, account.id), options }
}

export async function registerPasskey(
  accountId: string,
  challengeId: string,
  response: RegistrationResponseJSON,
  name: string,
) {
  const expectedChallenge = await takeChallenge('passkey-register', challengeId, accountId)
  let verification
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin(),
      expectedRPID: rpID(),
      requireUserVerification: false,
    })
  } catch {
    throw createError({ statusCode: 400, message: 'The passkey could not be verified.' })
  }
  if (!verification.verified) {
    throw createError({ statusCode: 400, message: 'The passkey could not be verified.' })
  }
  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo
  await authDb()
    .prepare(
      `INSERT INTO passkeys(id,account_id,public_key,counter,transports,device_type,backed_up,name,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      credential.id,
      accountId,
      Buffer.from(credential.publicKey).toString('base64url'),
      credential.counter,
      (credential.transports || []).join(','),
      credentialDeviceType,
      +credentialBackedUp,
      name.trim() || 'Passkey',
      Date.now(),
    )
}

export async function passkeyLoginOptions() {
  const options = await generateAuthenticationOptions({ rpID: rpID(), userVerification: 'preferred' })
  return { challengeId: await storeChallenge('passkey-login', options.challenge), options }
}

/** The account a passkey assertion signs in, after checking signature, challenge and counter. */
export async function verifyPasskeyLogin(challengeId: string, response: AuthenticationResponseJSON) {
  const expectedChallenge = await takeChallenge('passkey-login', challengeId)
  const key = await authDb()
    .prepare(
      `SELECT p.id,p.public_key,p.counter,p.transports,a.id AS account_id,a.email,a.created_at,a.disabled_at
    FROM passkeys p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    )
    .get<{
      id: string
      public_key: string
      counter: number
      transports: string
      account_id: string
      email: string
      created_at: number
      disabled_at: number | null
    }>(response.id)
  if (!key) throw createError({ statusCode: 401, message: 'This passkey is not registered here.' })
  let verification
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin(),
      expectedRPID: rpID(),
      requireUserVerification: false,
      credential: {
        id: key.id,
        publicKey: Buffer.from(key.public_key, 'base64url'),
        counter: key.counter,
        transports: key.transports
          ? (key.transports.split(',') as AuthenticatorTransportFuture[])
          : undefined,
      },
    })
  } catch {
    throw createError({ statusCode: 401, message: 'The passkey could not be verified.' })
  }
  if (!verification.verified) {
    throw createError({ statusCode: 401, message: 'The passkey could not be verified.' })
  }
  if (key.disabled_at) {
    throw createError({ statusCode: 403, message: 'This account is disabled. Ask an administrator.' })
  }
  await authDb()
    .prepare('UPDATE passkeys SET counter=?,last_used_at=? WHERE id=?')
    .run(verification.authenticationInfo.newCounter, Date.now(), key.id)
  return { id: key.account_id, email: key.email, created_at: key.created_at } satisfies Account
}

export async function renamePasskey(accountId: string, id: string, name: string) {
  return (
    await authDb()
      .prepare('UPDATE passkeys SET name=? WHERE id=? AND account_id=?')
      .run(name.trim() || 'Passkey', id, accountId)
  ).changes
}
export async function deletePasskey(accountId: string, id: string) {
  return (await authDb().prepare('DELETE FROM passkeys WHERE id=? AND account_id=?').run(id, accountId))
    .changes
}
