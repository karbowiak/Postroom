import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createError } from 'h3'
import Database from './sqlite'
import { config, databasePath } from './config'
import { accountContext, withAccount } from './account-context'
import { migrateDatabase } from '../database/migrator'
import { accountMigrations } from '../database/migrations'
import type { MailServer, GroupwareConnection, SmtpConnection } from '../../shared/connections'
import { mailServerKey, serverHost } from './server-identity'

export type MailCredentials = MailServer & { user: string; password: string }
export type CloudCredentials = { url: string; user: string; password: string }
/** An OpenAI-compatible endpoint (Requesty, OpenRouter, OpenAI) used instead of local Ollama. */
export type AICredentials = { baseUrl: string; apiKey: string }
export type Credentials = {
  mail: MailCredentials
  nextcloud: CloudCredentials | null
  groupware?: GroupwareConnection | null
  smtp?: SmtpConnection | null
  ai?: AICredentials | null
}
export interface Account {
  id: string
  email: string
  database_path: string
  created_at: number
}
const directory = dirname(databasePath)
export const registryPath = join(directory, 'accounts.sqlite')
let registry: Database | undefined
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
  // response without ever storing a usable browser credential in SQLite.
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
  return JSON.parse(
    Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]).toString('utf8'),
  )
}
export function authDb() {
  if (registry) return registry
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const sql = new Database(registryPath, { create: true })
  chmodSync(registryPath, 0o600)
  sql.pragma('journal_mode=WAL')
  sql.pragma('foreign_keys=ON')
  sql.pragma('busy_timeout=5000')
  try {
    migrateDatabase(sql, 'accounts', accountMigrations)
    registry = sql
    sql
      .transaction(() => {
        const rows = sql.prepare("SELECT id,credentials FROM accounts WHERE server_key=''").all() as {
          id: string
          credentials: string
        }[]
        for (const row of rows) {
          sql
            .prepare('UPDATE accounts SET server_key=? WHERE id=?')
            .run(mailServerKey(decryptCredentials(row.id, row.credentials).mail), row.id)
        }
      })
      .immediate()
    sql
      .transaction(() => {
        sql
          .prepare('INSERT OR IGNORE INTO instance_settings VALUES(?,?)')
          .run('mail', JSON.stringify({ host: config.IMAP_HOST, port: config.IMAP_PORT }))
        sql
          .prepare('INSERT OR IGNORE INTO instance_settings VALUES(?,?)')
          .run('nextcloud', config.NEXTCLOUD_URL)
        sql
          .prepare('INSERT OR IGNORE INTO instance_settings VALUES(?,?)')
          .run(
            'ollama_origins',
            JSON.stringify(
              (
                process.env.POSTROOM_OLLAMA_ORIGINS ||
                'http://127.0.0.1:11434,http://localhost:11434,http://[::1]:11434'
              ).split(','),
            ),
          )
        if (!sql.prepare("SELECT 1 FROM instance_settings WHERE key='legacy_migrated'").get()) {
          const email = config.IMAP_USER || (process.env.NODE_ENV === 'test' ? 'test@example.test' : '')
          if (email) {
            const account = registerAccount(
              {
                host: config.IMAP_HOST || 'mail.example.test',
                port: config.IMAP_PORT,
                user: email,
                password: config.IMAP_PASSWORD,
              },
              databasePath,
            )
            if (config.NEXTCLOUD_URL && config.NEXTCLOUD_PASSWORD) {
              saveCredentials(account.id, {
                ...credentials(account.id),
                nextcloud: {
                  url: config.NEXTCLOUD_URL,
                  user: config.NEXTCLOUD_USER || email,
                  password: config.NEXTCLOUD_PASSWORD,
                },
              })
            }
            if (config.MCP_API_TOKEN) {
              sql
                .prepare('INSERT OR IGNORE INTO api_tokens(token_hash,account_id,created_at) VALUES(?,?,?)')
                .run(digest(config.MCP_API_TOKEN), account.id, Date.now())
            }
            if (existsSync(databasePath)) {
              const old = new Database(databasePath)
              try {
                for (const table of ['sessions', 'oauth_clients', 'oauth_codes', 'oauth_tokens']) {
                  if (!old.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
                    continue
                  }
                  for (const row of old.prepare(`SELECT * FROM ${table}`).all() as any[]) {
                    if (table === 'sessions') {
                      sql
                        .prepare('INSERT OR IGNORE INTO sessions VALUES(?,?,?,?)')
                        .run(row.token_hash, account.id, row.email, row.expires_at)
                    }
                    if (table === 'oauth_clients') {
                      sql
                        .prepare('INSERT OR IGNORE INTO oauth_clients VALUES(?,?,?,?)')
                        .run(row.id, row.name, row.redirects, row.created_at)
                    }
                    if (table === 'oauth_codes') {
                      sql
                        .prepare(
                          'INSERT OR IGNORE INTO oauth_codes(code_hash,client_id,redirect_uri,challenge,resource,expires_at,account_id) VALUES(?,?,?,?,?,?,?)',
                        )
                        .run(
                          row.code_hash,
                          row.client_id,
                          row.redirect_uri,
                          row.challenge,
                          row.resource,
                          row.expires_at,
                          account.id,
                        )
                    }
                    if (table === 'oauth_tokens') {
                      sql
                        .prepare(
                          'INSERT OR IGNORE INTO oauth_tokens(token_hash,kind,client_id,resource,grant_id,expires_at,account_id) VALUES(?,?,?,?,?,?,?)',
                        )
                        .run(
                          row.token_hash,
                          row.kind,
                          row.client_id,
                          row.resource,
                          row.grant_id,
                          row.expires_at,
                          account.id,
                        )
                    }
                  }
                }
              } finally {
                old.close()
              }
            }
          }
          sql.prepare("INSERT INTO instance_settings VALUES('legacy_migrated','true')").run()
        }
      })
      .immediate()
    return sql
  } catch (error) {
    registry = undefined
    sql.close()
    throw error
  }
}
export function instanceConnections() {
  const get = (key: string) =>
    (authDb().prepare('SELECT value FROM instance_settings WHERE key=?').get(key) as { value: string }).value
  return {
    mail: JSON.parse(get('mail')) as { host: string; port: number },
    nextcloudUrl: get('nextcloud'),
    ollamaOrigins: process.env.POSTROOM_OLLAMA_ORIGINS
      ? process.env.POSTROOM_OLLAMA_ORIGINS.split(',').map(origin => new URL(origin.trim()).origin)
      : (JSON.parse(get('ollama_origins')) as string[]),
  }
}
export function listAccounts() {
  return authDb()
    .prepare('SELECT id,email,database_path,created_at FROM accounts ORDER BY created_at')
    .all() as Account[]
}
export function getAccount(id: string) {
  return authDb().prepare('SELECT id,email,database_path,created_at FROM accounts WHERE id=?').get(id) as
    Account | undefined
}
export function defaultAccount() {
  return listAccounts()[0]
}
export function currentAccount(): Account | undefined {
  const ctx = accountContext()
  if (ctx.accountId) {
    const account = getAccount(ctx.accountId)
    if (!account) throw createError({ statusCode: 401, message: 'Account is no longer available' })
    return account
  }
  if (ctx.inRequest) throw createError({ statusCode: 401, message: 'An authenticated account is required' })
  return defaultAccount()
}
export function credentials(id = currentAccount()?.id): Credentials {
  if (!id) throw new Error('No mail account is configured')
  const row = authDb().prepare('SELECT credentials FROM accounts WHERE id=?').get(id) as
    { credentials: string } | undefined
  if (!row) throw new Error('Account not found')
  return decryptCredentials(id, row.credentials)
}
export function saveCredentials(id: string, value: Credentials) {
  authDb().prepare('UPDATE accounts SET credentials=? WHERE id=?').run(encryptCredentials(id, value), id)
}
export function registerAccount(mail: MailCredentials, indexPath?: string) {
  mail = { ...mail, host: serverHost(mail.host), security: mail.security || 'tls' }
  const serverKey = mailServerKey(mail)
  const existing = authDb()
    .prepare(
      'SELECT id,email,database_path,created_at FROM accounts WHERE server_key=? AND email=? COLLATE BINARY',
    )
    .get(serverKey, mail.user) as Account | undefined
  if (existing) {
    saveCredentials(existing.id, { ...credentials(existing.id), mail })
    return existing
  }
  const id = randomUUID()
  const createdAt = Date.now()
  const path = indexPath || join(directory, 'accounts', `${id}.sqlite`)
  const email = mail.user
  authDb()
    .prepare(
      'INSERT INTO accounts(id,email,database_path,credentials,created_at,server_key) VALUES(?,?,?,?,?,?)',
    )
    .run(id, email, path, encryptCredentials(id, { mail, nextcloud: null }), createdAt, serverKey)
  return { id, email, database_path: path, created_at: createdAt }
}
export async function forTaskAccounts<T>(fn: () => Promise<T>) {
  const ctx = accountContext()
  if (ctx.accountId) return withAccount(ctx.accountId, fn)
  const results = []
  for (const account of listAccounts()) {
    try {
      results.push({ accountId: account.id, result: await withAccount(account.id, fn) })
    } catch {
      results.push({ accountId: account.id, error: 'Background task failed for this account' })
    }
  }
  return results
}
