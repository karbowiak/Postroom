import { SQL, type TransactionSQL } from 'bun'
import { AsyncLocalStorage } from 'node:async_hooks'
import { accountContext } from './account-context'
import { config } from './config'
import { migratePostgres, postgresMigrationStatus } from '../database/postgres/migrator'
import { encodeDatabaseText, decodeDatabaseText, mapDatabaseJson } from '../database/text'
import { trackDatabaseCall } from './database-activity'
const transactions = new AsyncLocalStorage<{
  sql: TransactionSQL
  accountId?: string
  binding: { pending: Promise<void> }
}>()
let pool: SQL | undefined
let fallbackAccount: string | undefined
export function setDefaultAccount(id: string | undefined) {
  fallbackAccount = id
}
export function postgres() {
  if (!config.DATABASE_URL) throw new Error('DATABASE_URL must point to PostgreSQL')
  return (pool ??= new SQL(config.DATABASE_URL, {
    max: config.DATABASE_POOL_SIZE,
    bigint: true,
    connection: { application_name: 'postroom', search_path: 'app,public', timezone: 'UTC' },
    idleTimeout: 30,
    connectionTimeout: 10,
  }))
}
export async function closePostgres() {
  await pool?.close()
  pool = undefined
}
const authTables = [
  'accounts',
  'instance_settings',
  'sessions',
  'browser_sessions',
  'api_tokens',
  'login_attempts',
  'oauth_clients',
  'oauth_codes',
  'oauth_tokens',
  'push_subscriptions',
  'invites',
  'recovery_codes',
  'passkeys',
  'auth_challenges',
  'password_resets',
  'audit_log',
]
const identities = new Set([
  'mailboxes',
  'messages',
  'chunks',
  'work_items',
  'dav_collections',
  'groupware_accounts',
  'mail_accounts',
  'connected_accounts',
  'dav_objects',
  'mail_tags',
  'annotation_events',
  'ai_requests',
  'live_events',
])
const jsonColumns: Record<string, string[]> = {
  messages: ['flags', 'attachments'],
  oauth_clients: ['redirects'],
  push_subscriptions: ['subscription'],
  mail_drafts: ['data'],
  mail_actions: ['payload', 'changes', 'failures'],
  mail_render_cache: ['inline_images'],
  live_events: ['payload'],
}
export type SqlParameter = string | number | bigint | boolean | Date | Uint8Array | null | undefined
type Row = ReturnType<typeof normalize>
function normalize(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => {
      if (typeof value === 'bigint') {
        const number = Number(value)
        if (!Number.isSafeInteger(number)) throw new Error('Database integer exceeds JavaScript safe range')
        return [key, number]
      }
      if (value instanceof Date) return [key, value.toISOString()]
      if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) {
        return [key, JSON.stringify(mapDatabaseJson(value, decodeDatabaseText))]
      }
      return [key, typeof value === 'string' ? decodeDatabaseText(value) : value]
    }),
  )
}
// Only placeholders outside SQL string literals are replaced. Values always travel separately.
function placeholders(statement: string) {
  let index = 0
  return statement.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\?/g, token =>
    token === '?' ? '$' + ++index : token,
  )
}
export function compilePostgresQuery(statement: string, scope: 'auth' | 'app') {
  let query = placeholders(statement)
  if (scope === 'auth') {
    const names = new RegExp('\\b(' + authTables.join('|') + ')\\b', 'g')
    query = query.replace(/'(?:''|[^'])*'|[^']+/g, segment =>
      segment.startsWith("'") ? segment : segment.replace(names, 'auth.$1'),
    )
  }
  const target = /\b(?:INSERT\s+INTO|UPDATE)\s+(?:\w+\.)?(\w+)/i.exec(query)?.[1]
  const columns = target ? jsonColumns[target] || [] : []
  // Bun serializes JSON parameters itself. Explicit text casts preserve the existing
  // boundary where domain functions serialize JSON, without double encoding it.
  if (columns.length) {
    const insert = /INSERT\s+INTO\s+[\w.]+\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i.exec(query)
    if (insert) {
      const names = insert[1]!.split(',').map(value => value.trim())
      const values = insert[2]!.split(',')
      for (const name of columns) {
        const parameter = values[names.indexOf(name)]?.trim()
        if (parameter && /^\$\d+$/.test(parameter)) {
          query = query.replace(new RegExp('\\' + parameter + '(?!\\d)', 'g'), parameter + '::text::jsonb')
        }
      }
    }
    for (const name of columns) {
      query = query.replace(
        new RegExp('\\b' + name + '\\s*=\\s*(\\$\\d+)(?![\\d:]|\\s*::)', 'g'),
        name + '=$1::text::jsonb',
      )
    }
  }
  const insertTable = /^\s*INSERT\s+INTO\s+(?:\w+\.)?(\w+)/i.exec(query)?.[1]
  const returning = !!insertTable && identities.has(insertTable) && !/\bRETURNING\b/i.test(query)
  return { query, returning }
}
export class PostgresDatabase {
  constructor(readonly scope: 'auth' | 'app') {}
  contextAccountId() {
    return this.accountId()
  }
  assertScope() {
    this.accountId()
  }
  private accountId() {
    const context = accountContext()
    const id = context.accountId || (!context.inRequest ? fallbackAccount : undefined)
    if (this.scope === 'app' && !id) throw new Error('An authenticated account is required')
    return this.scope === 'app' ? id : undefined
  }
  private async connection<T>(work: (sql: TransactionSQL) => Promise<T>) {
    const accountId = this.accountId()
    const current = transactions.getStore()
    if (current && (this.scope === 'auth' || current.accountId === accountId)) return work(current.sql)
    if (current && !current.accountId && accountId) {
      // Registration seeds app rows inside its registry transaction. Concurrent account
      // scopes must not overwrite the same connection's RLS context while another runs.
      const previous = current.binding.pending
      let release!: () => void
      current.binding.pending = new Promise<void>(resolve => {
        release = resolve
      })
      await previous
      try {
        await current.sql`SELECT set_config('postroom.account_id',${accountId},true)`
        return await transactions.run({ ...current, accountId }, () => work(current.sql))
      } finally {
        try {
          await current.sql`SELECT set_config('postroom.account_id','',true)`
        } finally {
          release()
        }
      }
    }
    return postgres().begin(async sql => {
      if (accountId) await sql`SELECT set_config('postroom.account_id',${accountId},true)`
      return transactions.run({ sql, accountId, binding: { pending: Promise.resolve() } }, () => work(sql))
    })
  }
  private activityAccountId() {
    return this.scope === 'app'
      ? this.accountId()
      : transactions.getStore()?.accountId || accountContext().accountId
  }
  prepare<T = Row>(statement: string) {
    const { query, returning } = compilePostgresQuery(statement, this.scope)
    const jsonParameters = new Set(
      [...query.matchAll(/\$(\d+)::text::jsonb/g)].map(match => Number(match[1]) - 1),
    )
    const execute = (parameters: SqlParameter[], write = false) =>
      trackDatabaseCall(this.activityAccountId(), () =>
        this.connection(sql =>
          sql.unsafe(
            query + (write && returning ? ' RETURNING id' : ''),
            parameters.map((value, index) => {
              if (typeof value !== 'string') return value === undefined ? null : value
              if (jsonParameters.has(index)) {
                return JSON.stringify(mapDatabaseJson(JSON.parse(value), encodeDatabaseText))
              }
              return encodeDatabaseText(value)
            }),
          ),
        ),
      )
    return {
      all: async <U = T>(...parameters: SqlParameter[]): Promise<U[]> =>
        (await execute(parameters)).map(normalize) as U[],
      get: async <U = T>(...parameters: SqlParameter[]): Promise<U | null> => {
        const rows = await execute(parameters)
        return rows[0] ? (normalize(rows[0]) as U) : null
      },
      one: async <U = T>(...parameters: SqlParameter[]): Promise<U> => {
        const rows = await execute(parameters)
        if (!rows[0]) throw new Error('Expected one database row')
        return normalize(rows[0]) as U
      },
      run: async (...parameters: SqlParameter[]) => {
        const rows = await execute(parameters, true)
        return { changes: Number(rows.count), lastInsertRowid: rows[0]?.id ? Number(rows[0].id) : 0 }
      },
    }
  }
  async exec(statement: string) {
    return trackDatabaseCall(this.activityAccountId(), () =>
      this.connection(sql => sql.unsafe(statement).simple()),
    )
  }
  transaction<T>(work: () => T | Promise<T>) {
    const immediate = () =>
      this.connection(async sql => {
        const current = transactions.getStore()!
        return sql.savepoint(nested =>
          transactions.run({ ...current, sql: nested }, () => Promise.resolve(work())),
        )
      })
    return { immediate }
  }
}
export const accountDatabase = new PostgresDatabase('app')
export const registryDatabase = new PostgresDatabase('auth')
export async function initializePostgres() {
  const [role] = await postgres()`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`
  if (role.rolsuper || role.rolbypassrls) {
    throw new Error('DATABASE_URL must use a non-superuser role without BYPASSRLS')
  }
  // A development server that shares a deployed database must not change its schema: the
  // deployment would refuse to start with a migration it does not know.
  if (config.POSTROOM_APPLY_MIGRATIONS === 'false') {
    const status = await postgresMigrationStatus(postgres())
    if (status.pending.length) {
      console.warn(
        `[database] ${status.pending.length} migration(s) not applied because POSTROOM_APPLY_MIGRATIONS=false: ${status.pending.join(', ')}`,
      )
    }
    return status
  }
  const status = await migratePostgres(postgres())
  await postgres()
    .unsafe(
      'GRANT USAGE ON SCHEMA app TO postroom_search; GRANT SELECT(account_id,id,search_document) ON app.messages TO postroom_search',
    )
    .simple()
  return status
}

export function databaseAccountId() {
  return accountDatabase.contextAccountId()
}
export function inDatabaseTransaction() {
  return !!transactions.getStore()
}
