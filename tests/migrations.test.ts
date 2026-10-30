import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as sqliteVec from 'sqlite-vec'
import Database from '../server/lib/sqlite'
import { migrateDatabase, migrationStatus, type Migration } from '../server/database/migrator'
import { indexMigrations, accountMigrations } from '../server/database/migrations'

function database() {
  const sql = new Database(':memory:')
  sql.pragma('foreign_keys=ON')
  sqliteVec.load(sql)
  return sql
}
const first: Migration = {
  id: '0001_start',
  steps: [
    {
      sql: "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO items VALUES(1,'preserved');",
    },
  ],
}
const second: Migration = { id: '0002_append', steps: [{ sql: "INSERT INTO items VALUES(2,'appended')" }] }

describe('Versioned SQLite migrations', () => {
  it('creates a fresh index once with FTS, settings, tags and folder metadata', () => {
    using sql = database()
    const result = migrateDatabase(sql, 'index', indexMigrations)
    expect(result.applied.map(row => row.id)).toEqual(indexMigrations.map(migration => migration.id))
    expect(result.pending).toEqual([])
    expect(sql.prepare('SELECT COUNT(*) n FROM mail_tags').get()).toEqual({ n: 6 })
    const settings = JSON.parse(
      (sql.prepare("SELECT value FROM app_settings WHERE key='ai.embeddings'").get() as { value: string })
        .value,
    )
    expect(settings.queryPrefix).toBe('Instruct: Given a search query, retrieve relevant emails.\nQuery: ')
    expect((sql.pragma('table_info(mailboxes)') as { name: string }[]).map(row => row.name)).toContain(
      'delimiter',
    )
    const changes = sql.prepare('SELECT total_changes() n').get()
    expect(migrateDatabase(sql, 'index', indexMigrations)).toEqual(result)
    expect(sql.prepare('SELECT total_changes() n').get()).toEqual(changes)
  })
  it('adopts the original v1 schema without losing IDs, FTS data, child rows or jobs', () => {
    using sql = database()
    sql.exec(indexMigrations[0].steps[0].sql.replaceAll(' AUTOINCREMENT', ''))
    sql.exec(`CREATE TABLE schema_version(version INTEGER PRIMARY KEY);INSERT INTO schema_version VALUES(1);
      INSERT INTO mailboxes(id,path,name) VALUES(5,'INBOX','Inbox');
      INSERT INTO messages(id,mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(9,5,1,'Migration','2026-10-01','originalkeyword','hash','now');
      INSERT INTO chunks(id,message_id,ordinal,text,content_hash) VALUES(11,9,0,'Original','hash');
      INSERT INTO jobs(chunk_id,job_key,model,available_at,created_at) VALUES(11,'job-11','model',0,0);`)
    migrateDatabase(sql, 'index', indexMigrations)
    expect(sql.prepare('SELECT id,mailbox_id FROM messages').get()).toEqual({ id: 9, mailbox_id: 5 })
    expect(sql.prepare('SELECT message_id FROM chunks').get()).toEqual({ message_id: 9 })
    expect(sql.prepare('SELECT chunk_id FROM jobs').get()).toEqual({ chunk_id: 11 })
    expect(
      sql.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'originalkeyword'").get(),
    ).toEqual({ rowid: 9 })
    sql.prepare("UPDATE messages SET text='changedkeyword' WHERE id=9").run()
    expect(
      sql.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'changedkeyword'").get(),
    ).toEqual({ rowid: 9 })
    expect(sql.pragma('foreign_key_check')).toEqual([])
    sql.exec('DELETE FROM messages WHERE id=9')
    expect(sql.prepare('SELECT COUNT(*) n FROM chunks').get()).toEqual({ n: 0 })
    expect(sql.prepare('SELECT COUNT(*) n FROM jobs').get()).toEqual({ n: 0 })
    const next = sql
      .prepare(
        "INSERT INTO messages(mailbox_id,uid,date,content_hash,indexed_at) VALUES(5,2,'now','next','now')",
      )
      .run()
    expect(Number(next.lastInsertRowid)).toBeGreaterThan(9)
  })
  it('adopts an existing current database without resetting settings, tags, vectors or sequences', () => {
    using sql = database()
    // This fixture represents the pre-journal development schema, before later
    // numbered migrations introduced new tables.
    migrateDatabase(sql, 'index', indexMigrations.slice(0, 3))
    sql.exec(`DROP TABLE _postroom_migrations;
      CREATE TABLE schema_version(version INTEGER PRIMARY KEY);INSERT INTO schema_version VALUES(2);
      DELETE FROM mail_tags WHERE name='Purchases';
      UPDATE app_settings SET value='{"enabled":false,"custom":"keep"}' WHERE key='ai.classification';
      INSERT INTO mailboxes(id,path,name) VALUES(500,'Archive/2025','2025');DELETE FROM mailboxes WHERE id=500;
      CREATE VIRTUAL TABLE vectors_fixture USING vec0(chunk_id INTEGER PRIMARY KEY,embedding float[4]);`)
    sql.prepare('INSERT INTO vectors_fixture VALUES(?,?)').run(42, new Float32Array([1, 0, 0, 0]))
    migrateDatabase(sql, 'index', indexMigrations)
    expect(sql.prepare("SELECT COUNT(*) n FROM mail_tags WHERE name='Purchases'").get()).toEqual({ n: 0 })
    expect(sql.prepare("SELECT value FROM app_settings WHERE key='ai.classification'").get()).toEqual({
      value: '{"enabled":false,"custom":"keep"}',
    })
    expect(sql.prepare('SELECT chunk_id FROM vectors_fixture').get()).toEqual({ chunk_id: 42 })
    expect(
      Number(sql.prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','Inbox')").run().lastInsertRowid),
    ).toBeGreaterThan(500)
    expect(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_version'").get()).toBeNull()
  })
  it('adopts the account registry without changing ciphertext or session ownership', () => {
    using sql = database()
    sql.exec(accountMigrations[0].steps[0].sql)
    sql
      .prepare('INSERT INTO accounts VALUES(?,?,?,?,?)')
      .run('alice', 'alice@example.test', '/fixture.sqlite', 'encrypted-fixture', 1)
    sql
      .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
      .run('session-hash', 'alice', 'alice@example.test', 123)
    migrateDatabase(sql, 'accounts', accountMigrations)
    expect(sql.prepare('SELECT credentials FROM accounts').get()).toEqual({
      credentials: 'encrypted-fixture',
    })
    expect(sql.prepare('SELECT account_id FROM sessions').get()).toEqual({ account_id: 'alice' })
  })
  it('rolls back all pending schema/data/history on failure and can retry', () => {
    using sql = database()
    migrateDatabase(sql, 'index', [first])
    const create: Migration = {
      id: '0002_create',
      foreignKeysOff: true,
      steps: [{ sql: "CREATE TABLE new_data(value TEXT);INSERT INTO new_data VALUES('keep on success');" }],
    }
    const failed: Migration = { id: '0003_fail', steps: [{ sql: 'INSERT INTO missing_table VALUES(1)' }] }
    expect(() => migrateDatabase(sql, 'index', [first, create, failed])).toThrow('0003_fail')
    expect(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='new_data'").get()).toBeNull()
    expect(sql.prepare('SELECT id FROM _postroom_migrations').all()).toEqual([{ id: first.id }])
    expect(sql.pragma('foreign_keys')).toEqual([{ foreign_keys: 1 }])
    expect(
      migrateDatabase(sql, 'index', [
        first,
        create,
        { ...failed, steps: [{ sql: "INSERT INTO items VALUES(3,'retry')" }] },
      ]).applied,
    ).toHaveLength(3)
  })
  it('checks foreign keys before committing and restores enforcement on failure', () => {
    using sql = database()
    const invalid: Migration = {
      id: '0001_invalid',
      foreignKeysOff: true,
      steps: [
        {
          sql: 'CREATE TABLE parents(id INTEGER PRIMARY KEY);CREATE TABLE children(parent_id INTEGER REFERENCES parents(id));INSERT INTO children VALUES(42);',
        },
      ],
    }
    expect(() => migrateDatabase(sql, 'index', [invalid])).toThrow('foreign-key check')
    expect(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='_postroom_migrations'").get()).toBeNull()
    expect(sql.pragma('foreign_keys')).toEqual([{ foreign_keys: 1 }])
  })
  it('rejects edits to applied migrations without running subsequent statements', () => {
    using sql = database()
    migrateDatabase(sql, 'index', [first])
    const edited = { ...first, steps: [{ sql: 'DROP TABLE items' }] }
    expect(() => migrateDatabase(sql, 'index', [edited, second])).toThrow('has changed')
    expect(sql.prepare('SELECT * FROM items').all()).toEqual([{ id: 1, value: 'preserved' }])
  })
  it('rejects downgrades, missing history entries and the wrong database scope', () => {
    using sql = database()
    migrateDatabase(sql, 'index', [first, second])
    expect(() => migrateDatabase(sql, 'index', [first])).toThrow('older than the database')
    expect(() => migrateDatabase(sql, 'accounts', [first, second])).toThrow('migration scope')
    sql.prepare('DELETE FROM _postroom_migrations WHERE id=?').run(first.id)
    expect(() => migrateDatabase(sql, 'index', [first, second])).toThrow('out-of-order')
  })
  it('does not create a journal while reporting pending migrations', () => {
    using sql = database()
    expect(migrationStatus(sql, 'index', [first]).pending).toEqual([first.id])
    expect(sql.prepare('SELECT COUNT(*) n FROM sqlite_master').get()).toEqual({ n: 0 })
  })
  it('refuses nested transactions and duplicate or unsorted migration IDs', () => {
    using sql = database()
    sql.transaction(() =>
      expect(() => migrateDatabase(sql, 'index', [first])).toThrow('existing transaction'),
    )()
    expect(() => migrateDatabase(sql, 'index', [first, first])).toThrow('unique, ascending')
    expect(() => migrateDatabase(sql, 'index', [second, first])).toThrow('unique, ascending')
  })
  it('refuses a legacy schema from a newer application', () => {
    using sql = database()
    sql.exec(
      'CREATE TABLE schema_version(version INTEGER PRIMARY KEY);INSERT INTO schema_version VALUES(999)',
    )
    expect(() => migrateDatabase(sql, 'index', indexMigrations)).toThrow('0001_core_cache')
    expect(sql.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 999 })
    expect(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='mailboxes'").get()).toBeNull()
  })
  it('serializes two concurrent Bun processes and applies a data migration exactly once', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postroom-migration-race-'))
    const file = join(directory, 'race.sqlite')
    const driver = new URL('../server/lib/sqlite.ts', import.meta.url).pathname
    const migrator = new URL('../server/database/migrator.ts', import.meta.url).pathname
    const source = `import Database from ${JSON.stringify(driver)};import {migrateDatabase} from ${JSON.stringify(migrator)};
      const sql=new Database(${JSON.stringify(file)});sql.pragma('busy_timeout=5000');
      sql.function('migration_delay',()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250);return 0});
      migrateDatabase(sql,'index',[{id:'0001_once',steps:[{sql:'SELECT migration_delay();CREATE TABLE counter(value INTEGER);INSERT INTO counter VALUES(1);'}]}]);sql.close();`
    try {
      const workers = [
        Bun.spawn([process.execPath, '--eval', source], { stdout: 'pipe', stderr: 'pipe' }),
        Bun.spawn([process.execPath, '--eval', source], { stdout: 'pipe', stderr: 'pipe' }),
      ]
      const codes = await Promise.all(workers.map(worker => worker.exited))
      for (let index = 0; index < codes.length; index++) {
        expect(codes[index], await new Response(workers[index]!.stderr).text()).toBe(0)
      }
      using sql = new Database(file)
      expect(sql.prepare('SELECT * FROM counter').all()).toEqual([{ value: 1 }])
      expect(sql.prepare('SELECT COUNT(*) n FROM _postroom_migrations').get()).toEqual({ n: 1 })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
