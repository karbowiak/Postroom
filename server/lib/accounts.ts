import { createHash, createHmac, randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { config } from './config'
import { accountContext, withAccount } from './account-context'
import { registryDatabase, setDefaultAccount } from './postgres'
import { seedAccount } from './seed-account'
import { rememberSecrets } from './secret-redaction'
import { createUserKey, masterKey, openSecret, sealSecret } from './secret-box'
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
  /** The pre-accounts mailbox, kept unread after its move to a mail account. */
  legacyMail?: { mail: MailCredentials; smtp: SmtpConnection | null } | null
  smtp?: SmtpConnection | null
  ai?: AICredentials | null
}
export interface Account {
  id: string
  email: string
  created_at: number
}
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export function browserSessionToken(sessionHash: string, rotatedAt: number) {
  // Domain separation keeps browser tokens distinct from encrypted credentials.
  // Reconstructing the current token lets concurrent tabs recover a lost renewal
  // response without ever storing a usable browser credential in the database.
  return createHmac('sha256', masterKey())
    .update(`postroom:browser-token:v1:${sessionHash}:${rotatedAt}`)
    .digest('base64url')
}
/** Seals a user's credentials envelope with their own key, bound to their account. */
export async function encryptCredentials(accountId: string, value: Credentials) {
  return await sealSecret(accountId, 'credentials', JSON.stringify(value))
}
export async function decryptCredentials(accountId: string, value: string): Promise<Credentials> {
  const result = JSON.parse(await openSecret(accountId, 'credentials', value)) as Credentials
  rememberSecrets(result)
  return result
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
/** The address mail is sent from: the current mail account's, else the sign-in email. */
export async function mailAddress() {
  const { currentMailAccount } = await import('./mail-accounts')
  const mailbox = await currentMailAccount()
  return mailbox?.email || mailbox?.user || (await currentAccount())!.email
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
  return await decryptCredentials(id, row.credentials)
}
export async function saveCredentials(id: string, value: Credentials) {
  rememberSecrets(value)
  await authDb()
    .prepare('UPDATE accounts SET credentials=? WHERE id=?')
    .run(await encryptCredentials(id, value), id)
}
export async function registerAccount(mail: MailCredentials): Promise<Account> {
  mail = { ...mail, host: serverHost(mail.host), security: mail.security || 'tls' }
  const serverKey = mailServerKey(mail)
  const existing = (await authDb()
    .prepare('SELECT id,email,created_at FROM accounts WHERE server_key=? AND email=?')
    .get<Account>(serverKey, mail.user)) as Account | undefined
  if (existing) {
    await saveCredentials(existing.id, { ...(await credentials(existing.id)), mail })
    await (await import('./mail-migration')).migrateLegacyMailFor(existing.id)
    return existing
  }
  const id = randomUUID()
  const createdAt = Date.now()
  await authDb()
    .transaction(async () => {
      await authDb()
        .prepare(
          'INSERT INTO accounts(id,email,data_key,credentials,created_at,server_key) VALUES(?,?,?,?,?,?)',
        )
        .run(
          id,
          mail.user,
          createUserKey(id),
          await encryptCredentials(id, { mail, nextcloud: null }),
          createdAt,
          serverKey,
        )
      await withAccount(id, async () => await seedAccount())
    })
    .immediate()
  // The mailbox becomes the account's first mail account.
  await (await import('./mail-migration')).migrateLegacyMailFor(id)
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
