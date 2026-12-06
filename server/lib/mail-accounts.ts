import { connectedAccountFor } from './connected-account-store'
import type { ConnectedProvider } from '../../shared/connected-accounts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createError } from 'h3'
import { databaseAccountId } from './postgres'
import type { MailCredentials } from './accounts'
import { openSecret, sealSecret } from './secret-box'
import { db, transaction } from './db'
import { rememberSecret } from './secret-redaction'
import type { ConnectionSecurity, SmtpConnection } from '../../shared/connections'
import type { MailPreferences } from '../../shared/mail'

/**
 * A user's mail accounts. Each has its own IMAP login, outgoing server and special folders; mailboxes
 * and drafts belong to one. Like groupware, mail code runs inside one account's scope
 * (`withMailAccount`), resolved from the mailbox or message it touches, so the IMAP and SMTP helpers
 * keep asking for "the" connection and get the right one.
 */
export type MailFolders = Partial<MailPreferences['folders']>
export type MailAccount = {
  id: number
  label: string
  email: string
  host: string
  port: number
  security: ConnectionSecurity
  user: string
  password: string
  smtp: SmtpConnection | null
  folders: MailFolders
  position: number
  createdAt: number
}
type Row = {
  id: number
  label: string
  email: string
  host: string
  port: number
  security: ConnectionSecurity
  username: string
  secret: string
  smtp: string | null
  folders: string
  position: number
  created_at: number
}

const scope = new AsyncLocalStorage<MailAccount>()
export const scopedMailAccount = () => scope.getStore()
export function withMailAccount<T>(account: MailAccount, work: () => Promise<T>) {
  const current = scope.getStore()
  if (current && current.id !== account.id) {
    throw createError({ statusCode: 400, message: 'This works within one mail account at a time.' })
  }
  return current ? work() : scope.run(account, work)
}

// The database's account (request, worker or default), which the secrets are sealed for.
const userId = () => databaseAccountId()!
async function decode(row: Row): Promise<MailAccount> {
  const password = await openSecret(userId(), `mail:${row.id}`, row.secret)
  rememberSecret(password)
  const smtp = row.smtp
    ? (JSON.parse(await openSecret(userId(), `smtp:${row.id}`, row.smtp)) as SmtpConnection)
    : null
  rememberSecret(smtp?.password)
  return {
    id: row.id,
    label: row.label,
    email: row.email,
    host: row.host,
    port: row.port,
    security: row.security,
    user: row.username,
    password,
    smtp,
    folders: JSON.parse(row.folders || '{}') as MailFolders,
    position: row.position,
    createdAt: row.created_at,
  }
}
const columns = 'id,label,email,host,port,security,username,secret,smtp,folders,position,created_at'

export async function mailAccountCount() {
  const { count } = await db()
    .prepare('SELECT count(*)::int AS count FROM mail_accounts')
    .one<{ count: number }>()
  return count
}
export async function listMailAccounts() {
  const rows = await db().prepare(`SELECT ${columns} FROM mail_accounts ORDER BY position,id`).all<Row>()
  return await Promise.all(rows.map(decode))
}
export async function getMailAccount(id: number, lock = false) {
  const row = await db()
    .prepare(`SELECT ${columns} FROM mail_accounts WHERE id=? ${lock ? 'FOR UPDATE' : ''}`)
    .get<Row>(id)
  if (!row) throw createError({ statusCode: 404, message: 'Mail account not found.' })
  return await decode(row)
}
/**
 * The account mail code works with: the scoped one, else the first (the default for new mail).
 * Undefined when no mailbox is connected yet.
 */
export async function currentMailAccount() {
  return scopedMailAccount() ?? (await listMailAccounts())[0]
}
/** IMAP credentials in the shape the IMAP client takes; empty when no mailbox is connected. */
export async function mailCredentials(): Promise<MailCredentials> {
  const account = await currentMailAccount()
  return account
    ? {
        host: account.host,
        port: account.port,
        security: account.security,
        user: account.user,
        password: account.password,
      }
    : { host: '', port: 993, security: 'tls', user: '', password: '' }
}

export async function accountForMessage(messageId: number) {
  const row = await db()
    .prepare('SELECT b.mail_account_id FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE m.id=?')
    .get<{ mail_account_id: number }>(messageId)
  return row ? await getMailAccount(row.mail_account_id) : null
}
/** Runs in the account that owns the message; unknown messages fall through for the caller to report. */
export async function inMessageScope<T>(messageId: number, work: () => Promise<T>) {
  const account = await accountForMessage(messageId)
  return account ? await withMailAccount(account, work) : await work()
}
/**
 * Steps into another mail account from inside one, for the few things that span two on purpose
 * (moving mail between accounts). Everything else stays within one account at a time.
 */
export async function inOtherMailAccount<T>(id: number, work: () => Promise<T>) {
  return await scope.run(await getMailAccount(id), work)
}
export async function inMailAccountScope<T>(id: number | undefined, work: () => Promise<T>) {
  if (id) return await withMailAccount(await getMailAccount(id), work)
  const account = await currentMailAccount()
  return account ? await withMailAccount(account, work) : await work()
}
export async function mailboxScope() {
  const account = await currentMailAccount()
  return {
    sql: 'mail_account_id = ?',
    params: [account?.id ?? null] as (number | null)[],
  }
}

type AccountInput = {
  label: string
  email: string
  host: string
  port: number
  security: ConnectionSecurity
  user: string
  password: string
  smtp?: SmtpConnection | null
  folders?: MailFolders
  /** The connected account this mailbox belongs to. */
  provider?: ConnectedProvider
  connectedAccountId?: number
}
const sealSmtp = async (id: number, smtp?: SmtpConnection | null) =>
  smtp ? await sealSecret(userId(), `smtp:${id}`, JSON.stringify(smtp)) : null

export async function createMailAccount(input: AccountInput) {
  return await transaction(async () => {
    const now = Date.now()
    if (
      await db()
        .prepare('SELECT 1 AS found FROM mail_accounts WHERE host=? AND port=? AND username=?')
        .get(input.host, input.port, input.user)
    ) {
      throw createError({ statusCode: 409, message: 'This mailbox is already connected.' })
    }
    const { position } = await db()
      .prepare('SELECT coalesce(max(position)+1,0)::int AS position FROM mail_accounts')
      .one<{ position: number }>()
    const result = await db()
      .prepare(
        `INSERT INTO mail_accounts(label,email,host,port,security,username,secret,smtp,folders,position,created_at,updated_at,connected_account_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.label,
        input.email,
        input.host,
        input.port,
        input.security,
        input.user,
        '',
        null,
        JSON.stringify(input.folders || {}),
        position,
        now,
        now,
        await connectedAccountFor(input.connectedAccountId, input.provider ?? 'imap', input.label),
      )
    // Secrets are bound to the row, so they are sealed once the row has its id.
    const id = result.lastInsertRowid
    await db()
      .prepare('UPDATE mail_accounts SET secret=?,smtp=? WHERE id=?')
      .run(await sealSecret(userId(), `mail:${id}`, input.password), await sealSmtp(id, input.smtp), id)
    return await getMailAccount(id)
  })
}
export async function updateMailAccount(account: MailAccount, change: Partial<AccountInput>) {
  await db()
    .prepare(
      `UPDATE mail_accounts SET label=coalesce(?,label),email=coalesce(?,email),
    host=coalesce(?,host),port=coalesce(?,port),security=coalesce(?,security),username=coalesce(?,username),
    secret=coalesce(?,secret),smtp=CASE WHEN ? THEN ? ELSE smtp END,folders=coalesce(?,folders),updated_at=? WHERE id=?`,
    )
    .run(
      change.label ?? null,
      change.email ?? null,
      change.host ?? null,
      change.port ?? null,
      change.security ?? null,
      change.user ?? null,
      change.password === undefined
        ? null
        : await sealSecret(userId(), `mail:${account.id}`, change.password),
      change.smtp !== undefined,
      await sealSmtp(account.id, change.smtp),
      change.folders ? JSON.stringify(change.folders) : null,
      Date.now(),
      account.id,
    )
  return await getMailAccount(account.id)
}
/** Called with the old row locked. A new service ID fences stale syncs and queued folder work. */
export async function replaceMailAccount(current: MailAccount, change: AccountInput) {
  const parent = await db()
    .prepare('SELECT connected_account_id FROM mail_accounts WHERE id=?')
    .one<{ connected_account_id: number }>(current.id)
  const drafts = await db()
    .prepare('SELECT id,state FROM mail_drafts WHERE mail_account_id=? ORDER BY id FOR UPDATE')
    .all<{ id: string; state: string }>(current.id)
  if (drafts.some(row => row.state === 'sending' || row.state === 'sent-unfiled')) {
    throw createError({
      statusCode: 409,
      message: 'Wait for sending and Sent filing to finish before changing the mailbox login.',
    })
  }
  // Acquire the same claims as save, upload and move; concurrent claims wait for this transaction.
  const owner = crypto.randomUUID()
  const held = await db()
    .prepare(
      `INSERT INTO leases(name,owner,expires_at)
    SELECT 'mail:draft:'||id,?,? FROM mail_drafts WHERE mail_account_id=? ORDER BY id
    ON CONFLICT(account_id,name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE leases.expires_at<?`,
    )
    .run(owner, Date.now() + 90000, current.id, Date.now())
  if (held.changes !== drafts.length) {
    throw createError({
      statusCode: 409,
      message: 'A draft is synchronizing. Try changing the mailbox again in a moment.',
    })
  }
  const next = await createMailAccount({
    ...change,
    connectedAccountId: parent.connected_account_id,
    folders: {},
  })
  await db().prepare('UPDATE mail_accounts SET position=? WHERE id=?').run(current.position, next.id)
  await db()
    .prepare(
      `UPDATE mail_drafts SET source_message_id=NULL WHERE source_message_id IN
    (SELECT m.id FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE b.mail_account_id=?)`,
    )
    .run(current.id)
  await db()
    .prepare(
      `UPDATE mail_drafts SET mail_account_id=?, remote_uid=NULL,remote_validity=NULL,remote_folder=NULL,
    remote_revision=revision+1,revision=revision+1,sent_message_id=NULL,send_at=NULL,
    warning=CASE WHEN state='queued' THEN 'Mailbox login changed. Review this draft before sending again.' ELSE warning END,
    state=CASE WHEN state='queued' THEN 'draft' ELSE state END WHERE mail_account_id=?`,
    )
    .run(next.id, current.id)
  await deleteMailAccount(current.id)
  await db().prepare('DELETE FROM leases WHERE owner=?').run(owner)
  return await getMailAccount(next.id)
}
/** Removes the account and what Postroom stored for it (mailboxes, messages, drafts); the server keeps everything. */
export async function deleteMailAccount(id: number) {
  return (await db().prepare('DELETE FROM mail_accounts WHERE id=?').run(id)).changes
}
