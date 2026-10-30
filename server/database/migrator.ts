import { createHash } from 'node:crypto'
import type Database from '../lib/sqlite'

export type DatabaseScope = 'accounts' | 'index'
export type MigrationStep =
  | { sql: string }
  | { addColumn: { table: string; name: string; definition: string } }
  | { monotonicIds: readonly string[] }
export interface Migration {
  id: string
  steps: readonly MigrationStep[]
  foreignKeysOff?: boolean
  legacyVersion?: { table: string; maximum: number }
}
export interface MigrationRecord {
  scope: string
  id: string
  checksum: string
  applied_at: number
  duration_ms: number
}
const journal = '_postroom_migrations'
const identifier = (value: string) => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) throw new Error('Invalid migration identifier')
  return `"${value}"`
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, canonical(value)]),
    )
  }
  return value
}
// Hash declarative migration content. Function.toString() is deliberately avoided:
// bundlers transform functions differently in dev, tests and deployment artifacts.
export function migrationChecksum(scope: DatabaseScope, migration: Migration) {
  return createHash('sha256')
    .update(JSON.stringify(canonical({ scope, ...migration })))
    .digest('hex')
}
function validateManifest(migrations: readonly Migration[]) {
  let previous = ''
  for (const migration of migrations) {
    if (!/^\d{4}_[a-z0-9_]+$/.test(migration.id) || migration.id <= previous) {
      throw new Error('Migrations must have unique, ascending numbered IDs')
    }
    previous = migration.id
  }
}
function records(sql: Database): MigrationRecord[] {
  if (!sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(journal)) return []
  return sql.prepare(`SELECT * FROM ${journal} ORDER BY id`).all() as MigrationRecord[]
}
export function migrationStatus(sql: Database, scope: DatabaseScope, migrations: readonly Migration[]) {
  validateManifest(migrations)
  const applied = records(sql)
  let problem: string | null = null
  for (let index = 0; index < applied.length; index++) {
    const row = applied[index]!
    const expected = migrations[index]
    if (row.scope !== scope) {
      problem = `Database belongs to the ${row.scope} migration scope, not ${scope}`
      break
    }
    if (!expected || expected.id !== row.id) {
      problem = `Unknown or out-of-order migration ${row.id}; this application may be older than the database`
      break
    }
    if (row.checksum !== migrationChecksum(scope, expected)) {
      problem = `Applied migration ${row.id} has changed; restore it and add a new migration`
      break
    }
  }
  return {
    scope,
    applied,
    pending: migrations.slice(applied.length).map(migration => migration.id),
    valid: !problem,
    problem,
  }
}
function monotonicIds(sql: Database, tables: readonly string[]) {
  for (const table of tables) {
    const name = identifier(table)
    const row = sql.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as
      { sql: string } | undefined
    if (!row || /\bAUTOINCREMENT\b/i.test(row.sql)) continue
    if (!/\bid INTEGER PRIMARY KEY\b/i.test(row.sql)) throw new Error(`Cannot migrate IDs for ${table}`)
    const target = identifier(`migration_${table}`)
    const definitions = sql
      .prepare(
        "SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL",
      )
      .all(table) as { sql: string }[]
    const create = row.sql
      .replace(/^CREATE TABLE\s+(?:"[^"]+"|\w+)/i, `CREATE TABLE ${target}`)
      .replace(/\bid INTEGER PRIMARY KEY\b/i, 'id INTEGER PRIMARY KEY AUTOINCREMENT')
    sql.exec(create)
    sql.exec(
      `INSERT INTO ${target} SELECT * FROM ${name}; DROP TABLE ${name}; ALTER TABLE ${target} RENAME TO ${name};`,
    )
    for (const definition of definitions) sql.exec(definition.sql)
  }
}
function applyStep(sql: Database, step: MigrationStep) {
  if ('sql' in step) {
    sql.exec(step.sql)
    return
  }
  if ('monotonicIds' in step) {
    monotonicIds(sql, step.monotonicIds)
    return
  }
  const { table, name, definition } = step.addColumn
  const columns = sql.pragma(`table_info(${identifier(table)})`) as { name: string }[]
  if (!columns.length) throw new Error(`Missing migration table ${table}`)
  if (!columns.some(column => column.name === name)) {
    sql.exec(`ALTER TABLE ${identifier(table)} ADD COLUMN ${identifier(name)} ${definition}`)
  }
}
export function migrateDatabase(sql: Database, scope: DatabaseScope, migrations: readonly Migration[]) {
  validateManifest(migrations)
  if (sql.inTransaction) throw new Error('Database migrations must run outside an existing transaction')
  const before = migrationStatus(sql, scope, migrations)
  if (!before.valid) throw new Error(before.problem!)
  if (!before.pending.length) return before
  const foreignKeys = Number((sql.pragma('foreign_keys') as { foreign_keys: number }[])[0]!.foreign_keys)
  const disableKeys = migrations.slice(before.applied.length).some(migration => migration.foreignKeysOff)
  if (disableKeys) sql.pragma('foreign_keys=OFF')
  try {
    // The writer lock covers the history recheck, schema/data changes and journal.
    // A second process waits, then sees the committed migrations and does no work.
    sql
      .transaction(() => {
        sql.exec(
          `CREATE TABLE IF NOT EXISTS ${journal}(scope TEXT NOT NULL,id TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at INTEGER NOT NULL,duration_ms INTEGER NOT NULL)`,
        )
        const current = migrationStatus(sql, scope, migrations)
        if (!current.valid) throw new Error(current.problem!)
        for (const migration of migrations.slice(current.applied.length)) {
          const started = Date.now()
          try {
            if (migration.legacyVersion) {
              const { table, maximum } = migration.legacyVersion
              if (sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
                const versions = sql.prepare(`SELECT version FROM ${identifier(table)}`).all() as {
                  version: number
                }[]
                if (
                  versions.length !== 1 ||
                  !Number.isInteger(versions[0]!.version) ||
                  versions[0]!.version < 1 ||
                  versions[0]!.version > maximum
                ) {
                  throw new Error('Unsupported legacy schema version')
                }
              }
            }
            for (const step of migration.steps) applyStep(sql, step)
            sql
              .prepare(`INSERT INTO ${journal} VALUES(?,?,?,?,?)`)
              .run(scope, migration.id, migrationChecksum(scope, migration), Date.now(), Date.now() - started)
          } catch (cause) {
            throw new Error(`Database migration ${scope}/${migration.id} failed`, { cause })
          }
        }
        if (sql.pragma('foreign_key_check').length) {
          throw new Error('Database migration failed its foreign-key check')
        }
      })
      .immediate()
  } finally {
    if (disableKeys) sql.pragma(`foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`)
  }
  return migrationStatus(sql, scope, migrations)
}
