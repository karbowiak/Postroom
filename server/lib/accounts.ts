import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { createError } from 'h3'
import { config, dataDirectory } from './config'
import { accountContext, withAccount } from './account-context'
import { registryDatabase, setDefaultAccount } from './postgres'
import { seedAccount } from './seed-account'
import { rememberSecrets } from './secret-redaction'
import type { MailServer, GroupwareConnection, SmtpConnection } from '../../shared/connections'
import { mailServerKey, serverHost } from './server-identity'
export type MailCredentials = MailServer & {
  user: string
  password: string
}
export type CloudCredentials = {
  url: string
  user: string
  password: string
}
/** An OpenAI-compatible endpoint (Requesty, OpenRouter, OpenAI) used instead of local Ollama. */
export type AICredentials = {
  baseUrl: string
  apiKey: string
}
export type Credentials = {
  mail: MailCredentials
  nextcloud: CloudCredentials | null
  groupware?: GroupwareConnection | null
  /** The pre-accounts groupware connection, kept unread after its move to groupware accounts. */
  legacyGroupware?: GroupwareConnection | null
  smtp?: SmtpConnection | null
  ai?: AICredentials | null
}
export interface Account {
  id: string
  email: string
  created_at: number
}
const directory = dataDirectory
let key: Buffer | undefined
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
function credentialKey() {
  if (key) return key
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (process.env.POSTROOM_MASTER_KEY) {
    if (!/^[0-9a-f]{64}$/i.test(process.env.POSTROOM_MASTER_KEY)) {
      throw new Error('POSTROOM_MASTER_KEY must be 32 bytes encoded as hex')
    }
    return (key = Buffer.from(process.env.POSTROOM_MASTER_KEY, 'hex'))
  }
  const path = join(directory, 'credentials.key')
  if (!existsSync(path)) {
    try {
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' })
    } catch (error: any) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  chmodSync(path, 0o600)
  key = readFileSync(path)
  if (key.length !== 32) throw new Error('The credential encryption key has an invalid length')
  return key
}
export function browserSessionToken(sessionHash: string, rotatedAt: number) {
  // Domain separation keeps browser tokens distinct from encrypted credentials.
  // Reconstructing the current token lets concurrent tabs recover a lost renewal
  // response without ever storing a usable browser credential in the database.
  return createHmac('sha256', credentialKey())
    .update(`postroom:browser-token:v1:${sessionHash}:${rotatedAt}`)
    .digest('base64url')
}
export function encryptCredentials(accountId: string, value: Credentials) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', credentialKey(), iv)
  cipher.setAAD(Buffer.from(`postroom:credentials:v1:${accountId}`))
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  })
}
export function decryptCredentials(accountId: string, value: string): Credentials {
  const payload = JSON.parse(value)
  if (payload.v !== 1) throw new Error('Unsupported credential format')
  const decipher = createDecipheriv('aes-256-gcm', credentialKey(), Buffer.from(payload.iv, 'base64'))
  decipher.setAAD(Buffer.from(`postroom:credentials:v1:${accountId}`))
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'))
  const result = JSON.parse(
    Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]).toString('utf8'),
  ) as Credentials
  rememberSecrets(result)
  return result
}
/** Encrypts a small secret (e.g. a TOTP seed) bound to its account and purpose. */
export function sealSecret(accountId: string, purpose: string, value: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', credentialKey(), iv)
  cipher.setAAD(Buffer.from(`postroom:${purpose}:v1:${accountId}`))
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  })
}
export function openSecret(accountId: string, purpose: string, sealed: string) {
  const payload = JSON.parse(sealed)
  if (payload.v !== 1) throw new Error('Unsupported secret format')
  const decipher = createDecipheriv('aes-256-gcm', credentialKey(), Buffer.from(payload.iv, 'base64'))
  decipher.setAAD(Buffer.from(`postroom:${purpose}:v1:${accountId}`))
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]).toString(
    'utf8',
  )
}
export function authDb() {
  return registryDatabase
}
export async function initializeAccounts() {
  for (const [name, value] of [
    ['mail', JSON.stringify({ host: config.IMAP_HOST, port: config.IMAP_PORT })],
    ['nextcloud', config.NEXTCLOUD_URL],
    [
      'ollama_origins',
      JSON.stringify(
        (
          process.env.POSTROOM_OLLAMA_ORIGINS ||
          'http://127.0.0.1:11434,http://localhost:11434,http://[::1]:11434'
        ).split(','),
      ),
    ],
  ]) {
    await authDb()
      .prepare('INSERT INTO instance_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING')
      .run(name, value)
  }
  setDefaultAccount((await listAccounts())[0]?.id)
}
export async function instanceConnections() {
  const rows = (await authDb()
    .prepare('SELECT key,value FROM instance_settings WHERE key IN (?,?,?)')
    .all('mail', 'nextcloud', 'ollama_origins')) as {
    key: string
    value: string
  }[]
  const values = Object.fromEntries(rows.map(row => [row.key, row.value]))
  return {
    mail: JSON.parse(values.mail || '{}') as {
      host: string
      port: number
    },
    nextcloudUrl: values.nextcloud || '',
    ollamaOrigins: process.env.POSTROOM_OLLAMA_ORIGINS
      ? process.env.POSTROOM_OLLAMA_ORIGINS.split(',').map(origin => new URL(origin.trim()).origin)
      : (JSON.parse(values.ollama_origins || '[]') as string[]),
  }
}
/** Active accounts; disabled ones get no background work, live mail or sessions. */
export async function listAccounts(): Promise<Account[]> {
  return await authDb()
    .prepare('SELECT id,email,created_at FROM accounts WHERE disabled_at IS NULL ORDER BY created_at')
    .all<Account>()
}
export async function getAccount(id: string): Promise<Account | undefined> {
  return (
    (await authDb()
      .prepare('SELECT id,email,created_at FROM accounts WHERE id=? AND disabled_at IS NULL')
      .get<Account>(id)) ?? undefined
  )
}
/** The address mail is sent from: the connected mailbox, else the sign-in email. */
export async function mailAddress() {
  const account = (await currentAccount())!
  return (await credentials(account.id)).mail.user || account.email
}
/** Credentials for a user who has not connected mail yet. */
export function emptyCredentials(): Credentials {
  return { mail: { host: '', port: 993, security: 'tls', user: '', password: '' }, nextcloud: null }
}
export async function defaultAccount() {
  return (await listAccounts())[0]
}
export async function currentAccount(): Promise<Account | undefined> {
  const context = accountContext()
  if (context.accountId) {
    const account = await getAccount(context.accountId)
    if (!account) throw createError({ statusCode: 401, message: 'Account is no longer available' })
    return account
  }
  if (context.inRequest) {
    throw createError({ statusCode: 401, message: 'An authenticated account is required' })
  }
  return await defaultAccount()
}
export async function credentials(id?: string): Promise<Credentials> {
  id ??= (await currentAccount())?.id
  if (!id) throw new Error('No mail account is configured')
  const row = (await authDb().prepare('SELECT credentials FROM accounts WHERE id=?').get(id)) as
    | {
        credentials: string
      }
    | undefined
  if (!row) throw new Error('Account not found')
  return decryptCredentials(id, row.credentials)
}
export async function saveCredentials(id: string, value: Credentials) {
  rememberSecrets(value)
  await authDb()
    .prepare('UPDATE accounts SET credentials=? WHERE id=?')
    .run(encryptCredentials(id, value), id)
}
export async function registerAccount(mail: MailCredentials): Promise<Account> {
  mail = { ...mail, host: serverHost(mail.host), security: mail.security || 'tls' }
  const serverKey = mailServerKey(mail)
  const existing = (await authDb()
    .prepare('SELECT id,email,created_at FROM accounts WHERE server_key=? AND email=?')
    .get<Account>(serverKey, mail.user)) as Account | undefined
  if (existing) {
    await saveCredentials(existing.id, { ...(await credentials(existing.id)), mail })
    return existing
  }
  const id = randomUUID()
  const createdAt = Date.now()
  await authDb()
    .transaction(async () => {
      await authDb()
        .prepare('INSERT INTO accounts(id,email,credentials,created_at,server_key) VALUES(?,?,?,?,?)')
        .run(id, mail.user, encryptCredentials(id, { mail, nextcloud: null }), createdAt, serverKey)
      await withAccount(id, async () => await seedAccount())
    })
    .immediate()
  setDefaultAccount((await listAccounts())[0]?.id)
  return { id, email: mail.user, created_at: createdAt }
}
export async function forTaskAccounts<T>(fn: () => Promise<T>) {
  const context = accountContext()
  if (context.accountId) return await withAccount(context.accountId, fn)
  const results = []
  for (const account of await listAccounts()) {
    try {
      results.push({ accountId: account.id, result: await withAccount(account.id, fn) })
    } catch {
      results.push({ accountId: account.id, error: 'Background task failed for this account' })
    }
  }
  return results
}
