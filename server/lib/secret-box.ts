import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { dataDirectory } from './config'
import { registryDatabase } from './postgres'

/**
 * How Postroom keeps the passwords people use for other services.
 *
 * Layer 1, the master key, lives outside the database: POSTROOM_MASTER_KEY, else a 0600 key file in the
 * data directory. Retired master keys (POSTROOM_RETIRED_MASTER_KEYS, comma-separated hex) still open
 * old data while it is re-sealed.
 *
 * Layer 2, a random data key per user, is stored on the user's row sealed with the master key; the
 * envelope names the master key that sealed it, so rotating the master key re-seals one small key per user.
 *
 * Every secret is sealed with its user's key and bound to what it belongs to: the user id and a binding
 * such as `credentials`, `totp`, `mail:12` or `groupware:3`. Both are passed explicitly by the caller,
 * never taken from the surrounding request or worker, and a secret copied to another row or user does
 * not open. A database dump or backup alone exposes no service password.
 */

type MasterKey = { id: string; key: Buffer }
type Envelope = { v: number; kid?: string; iv: string; tag: string; data: string }

const keyId = (key: Buffer) => createHash('sha256').update(key).digest('hex').slice(0, 12)
function parseKey(hex: string, name: string) {
  if (!/^[0-9a-f]{64}$/i.test(hex.trim())) throw new Error(`${name} must be 32 bytes encoded as hex`)
  return Buffer.from(hex.trim(), 'hex')
}
let keyring: { current: MasterKey; all: MasterKey[] } | undefined
function loadCurrentKey() {
  if (process.env.POSTROOM_MASTER_KEY) return parseKey(process.env.POSTROOM_MASTER_KEY, 'POSTROOM_MASTER_KEY')
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 })
  const path = join(dataDirectory, 'credentials.key')
  if (!existsSync(path)) {
    try {
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error
    }
  }
  chmodSync(path, 0o600)
  const key = readFileSync(path)
  if (key.length !== 32) throw new Error('The credential encryption key has an invalid length')
  return key
}
function masterKeys() {
  if (keyring) return keyring
  const current = loadCurrentKey()
  const retired = (process.env.POSTROOM_RETIRED_MASTER_KEYS || '')
    .split(',')
    .filter(Boolean)
    .map(value => parseKey(value, 'POSTROOM_RETIRED_MASTER_KEYS'))
  const all = [current, ...retired].map(key => ({ id: keyId(key), key }))
  return (keyring = { current: all[0]!, all })
}
/** Re-reads the master key configuration, e.g. after adding a new key and retiring the old one. */
export function reloadMasterKeys() {
  keyring = undefined
  userKeys.clear()
}
/** The current master key, also used to sign browser session tokens. */
export function masterKey() {
  return masterKeys().current.key
}

function seal(key: Buffer, aad: string, plaintext: Buffer, extra: Partial<Envelope> = {}) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad))
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return JSON.stringify({
    v: 2,
    ...extra,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  })
}
function open(key: Buffer, aad: string, envelope: Envelope) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
  decipher.setAAD(Buffer.from(aad))
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()])
}
const parse = (sealed: string) => JSON.parse(sealed) as Envelope

// ---- Per-user data keys -------------------------------------------------------------------------

const userKeyAad = (accountId: string) => `postroom:user-key:v2:${accountId}`
const userKeys = new Map<string, Buffer>()

/** A fresh data key for a new user, sealed for their row. It is cached, so their first secrets seal at once. */
export function createUserKey(accountId: string) {
  const key = randomBytes(32)
  userKeys.set(accountId, key)
  const master = masterKeys().current
  return seal(master.key, userKeyAad(accountId), key, { kid: master.id })
}
function unwrapUserKey(accountId: string, wrapped: string) {
  const envelope = parse(wrapped)
  const master = masterKeys().all.find(item => item.id === envelope.kid)
  if (!master) throw new Error('This data was sealed with a master key that is not configured')
  return open(master.key, userKeyAad(accountId), envelope)
}
async function userKey(accountId: string) {
  const cached = userKeys.get(accountId)
  if (cached) return cached
  const row = await registryDatabase
    .prepare('SELECT data_key FROM accounts WHERE id=?')
    .get<{ data_key: string | null }>(accountId)
  if (!row) throw new Error('Account not found')
  let wrapped = row.data_key
  if (!wrapped) {
    // Users from before per-user keys get one on first use; a concurrent first use keeps the winner.
    await registryDatabase
      .prepare('UPDATE accounts SET data_key=? WHERE id=? AND data_key IS NULL')
      .run(createUserKey(accountId), accountId)
    userKeys.delete(accountId)
    wrapped = (
      await registryDatabase
        .prepare('SELECT data_key FROM accounts WHERE id=?')
        .one<{ data_key: string }>(accountId)
    ).data_key
  }
  const key = unwrapUserKey(accountId, wrapped)
  userKeys.set(accountId, key)
  return key
}
/** Forgets a cached user key, e.g. after the user is deleted. */
export function forgetUserKey(accountId: string) {
  userKeys.delete(accountId)
}

// ---- Secrets ------------------------------------------------------------------------------------

const secretAad = (accountId: string, binding: string) => `postroom:secret:v2:${accountId}:${binding}`

/** Seals a secret for one user and one place (`credentials`, `totp`, `mail:<id>`, `smtp:<id>`, `groupware:<id>`). */
export async function sealSecret(accountId: string, binding: string, value: string) {
  return seal(await userKey(accountId), secretAad(accountId, binding), Buffer.from(value, 'utf8'))
}
/**
 * Opens a sealed secret. Envelopes from before per-user keys (version 1) were sealed with the master
 * key and bound to the user and the kind of secret; they still open until the startup upgrade re-seals them.
 */
export async function openSecret(accountId: string, binding: string, sealed: string) {
  const envelope = parse(sealed)
  if (envelope.v === 2) {
    return open(await userKey(accountId), secretAad(accountId, binding), envelope).toString('utf8')
  }
  if (envelope.v !== 1) throw new Error('Unsupported secret format')
  const aad = `postroom:${binding.split(':')[0]}:v1:${accountId}`
  for (const master of masterKeys().all) {
    try {
      return open(master.key, aad, envelope).toString('utf8')
    } catch {
      /* try the next configured master key */
    }
  }
  throw new Error('This secret could not be opened with the configured master keys')
}
/** Whether a sealed value already uses per-user keys. */
export const isCurrentSeal = (sealed: string) => parse(sealed).v === 2

/** Re-seals user keys that a retired master key sealed. Returns how many changed. */
export async function rewrapUserKeys() {
  const current = masterKeys().current
  const rows = await registryDatabase
    .prepare('SELECT id,data_key FROM accounts WHERE data_key IS NOT NULL')
    .all<{ id: string; data_key: string }>()
  let changed = 0
  for (const row of rows) {
    if (parse(row.data_key).kid === current.id) continue
    const key = unwrapUserKey(row.id, row.data_key)
    await registryDatabase
      .prepare('UPDATE accounts SET data_key=? WHERE id=? AND data_key=?')
      .run(seal(current.key, userKeyAad(row.id), key, { kid: current.id }), row.id, row.data_key)
    changed++
  }
  return changed
}
