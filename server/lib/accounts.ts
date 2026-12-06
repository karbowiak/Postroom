import { createHash, createHmac } from 'node:crypto'
import { createError } from 'h3'
import { accountContext, withAccount } from './account-context'
import { registryDatabase, setDefaultAccount } from './postgres'
import { rememberSecret } from './secret-redaction'
import { masterKey, openSecret, sealSecret } from './secret-box'
import type { MailServer } from '../../shared/connections'
export type MailCredentials = MailServer & {
  user: string
  password: string
}
/** An OpenAI-compatible endpoint (Requesty, OpenRouter, OpenAI) used instead of local Ollama. */
export type AICredentials = {
  baseUrl: string
  apiKey: string
}
export type Credentials = {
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
  rememberSecret(result.ai?.apiKey)
  return result
}
export function authDb() {
  return registryDatabase
}
export async function initializeAccounts() {
  setDefaultAccount((await listAccounts())[0]?.id)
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
  rememberSecret(value.ai?.apiKey)
  await authDb()
    .prepare('UPDATE accounts SET credentials=? WHERE id=?')
    .run(await encryptCredentials(id, value), id)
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
