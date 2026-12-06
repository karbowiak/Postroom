import { SQL } from 'bun'
import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  migratePostgres,
  postgresMigrationStatus,
  postgresMigrations,
} from '../server/database/postgres/migrator'
// The supplied URL is only used to provision a disposable database and test role.
// No test uses the application database for its schema or fixtures.
const connection = process.env.POSTROOM_POSTGRES_TEST_URL
describe.skipIf(!connection)('PostgreSQL baseline', () => {
  const suffix = randomBytes(8).toString('hex')
  const database = `postroom_test_${suffix}`
  const role = `postroom_test_${suffix}`
  const alice = randomUUID()
  const bob = randomUUID()
  let admin: SQL
  let sql: SQL
  beforeAll(async () => {
    admin = new SQL(connection!, { max: 1 })
    await admin.unsafe(`CREATE DATABASE ${database}`)
    const url = new URL(connection!)
    url.pathname = `/${database}`
    sql = new SQL(url.href, { max: 3 })
    await Promise.all([migratePostgres(sql), migratePostgres(sql)])
    await admin.unsafe(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`)
    await sql.unsafe(`GRANT USAGE ON SCHEMA app,auth TO ${role}`)
    await sql.unsafe(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA app,auth TO ${role}`)
    await sql.unsafe(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA app TO ${role}`)
    for (const id of [alice, bob]) {
      await sql`
        INSERT INTO auth.accounts(id,email,server_key,credentials,created_at)
        VALUES(${id},${`${id}@example.test`},'fixture','encrypted fixture',${Date.now()})
      `
      await asAccount(
        id,
        transaction => transaction`
        INSERT INTO app.mailboxes(id,path,name) VALUES(1,'INBOX','Inbox')
      `,
      )
      await asAccount(
        id,
        transaction => transaction`
        INSERT INTO app.messages(id,mailbox_id,uid,date,subject,content_hash,indexed_at)
        VALUES(1,1,1,now(),'Newsletters and receipts','fixture',now())
      `,
      )
    }
  })
  afterAll(async () => {
    await sql?.close()
    if (admin) {
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
        await admin.unsafe(`DROP ROLE IF EXISTS ${role}`)
      } finally {
        await admin.close()
      }
    }
  })
  async function asAccount<T>(id: string | undefined, work: (transaction: SQL) => Promise<T>) {
    return await sql.begin(async transaction => {
      await transaction.unsafe(`SET LOCAL ROLE ${role}`)
      if (id) await transaction`SELECT set_config('postroom.account_id',${id},true)`
      return await work(transaction)
    })
  }
  it('creates one baseline, serializes concurrent runners and safely runs again', async () => {
    const status = await migratePostgres(sql)
    expect(status.pending).toEqual([])
    expect(status.applied.map(record => record.id)).toEqual(postgresMigrations.map(migration => migration.id))
    const [tables] = await sql`
      SELECT count(*)::integer AS count FROM pg_tables WHERE schemaname IN ('auth','app') AND NOT EXISTS(SELECT 1 FROM pg_class c WHERE c.oid=(quote_ident(schemaname)||'.'||quote_ident(tablename))::regclass AND c.relispartition)
    `
    expect(tables.count).toBe(44)
  })
  it('rejects modified applied migrations', async () => {
    await expect(
      migratePostgres(sql, [{ ...postgresMigrations[0]!, sql: postgresMigrations[0]!.sql + '\n-- changed' }]),
    ).rejects.toThrow('has changed')
  })
  it('rolls back the schema and journal together when a later migration fails', async () => {
    await expect(
      migratePostgres(sql, [
        ...postgresMigrations,
        {
          id: '9999_failure',
          sql: 'CREATE TABLE public.rollback_fixture(id integer); SELECT missing_function();',
        },
      ]),
    ).rejects.toThrow(/missing_function/)
    const [table] = await sql`SELECT to_regclass('public.rollback_fixture') AS name`
    expect(table.name).toBeNull()
    expect((await postgresMigrationStatus(sql)).applied).toHaveLength(postgresMigrations.length)
  })
  it('enforces row security on every account-owned table', async () => {
    const [tables] = await sql`
      SELECT count(*)::integer AS count FROM pg_tables t JOIN pg_class c
      ON c.oid=(quote_ident(t.schemaname)||'.'||quote_ident(t.tablename))::regclass
      WHERE t.schemaname='app' AND c.relrowsecurity AND c.relforcerowsecurity AND NOT c.relispartition
    `
    expect(tables.count).toBe(28)
  })
  it('isolates simultaneous accounts even when their message IDs overlap', async () => {
    const reads = await Promise.all(
      [alice, bob].map(
        async id =>
          await asAccount(
            id,
            transaction =>
              transaction<{ account_id: string; id: bigint }[]>`SELECT account_id,id FROM app.messages`,
          ),
      ),
    )
    expect(reads[0]!.map(row => row.account_id)).toEqual([alice])
    expect(reads[1]!.map(row => row.account_id)).toEqual([bob])
  })
  it('denies cross-account writes and returns no rows without account context', async () => {
    await expect(
      asAccount(
        alice,
        transaction => transaction`
      INSERT INTO app.mailboxes(account_id,path,name) VALUES(${bob},'forbidden','Forbidden')
    `,
      ),
    ).rejects.toThrow()
    const rows = await asAccount(undefined, transaction => transaction`SELECT * FROM app.messages`)
    expect(rows).toHaveLength(0)
  })
  it('prevents relationships from pointing into another account', async () => {
    await asAccount(
      alice,
      transaction => transaction`
      INSERT INTO app.mailboxes(id,path,name) VALUES(99,'private','Private')
    `,
    )
    await expect(
      asAccount(
        bob,
        transaction => transaction`
      INSERT INTO app.messages(mailbox_id,uid,date,content_hash,indexed_at)
      VALUES(99,2,now(),'forbidden',now())
    `,
      ),
    ).rejects.toThrow()
  })
  it('builds searchable documents when mail is inserted', async () => {
    const rows = await asAccount(
      alice,
      transaction => transaction<{ id: bigint }[]>`
      SELECT id FROM app.messages
      WHERE search_document @@ to_tsquery('simple','newsletter:*')
    `,
    )
    expect(rows.map(row => Number(row.id))).toEqual([1])
  })
  it('preserves full precision 4096-dimensional vectors and rejects dimension mismatches', async () => {
    await asAccount(alice, async transaction => {
      await transaction`
        INSERT INTO app.chunks(id,message_id,ordinal,text,content_hash) VALUES(1,1,0,'Fixture','fixture')
      `
      await transaction`
        INSERT INTO app.embedding_indexes(key,provider,model,dimensions,created_at)
        VALUES('fixture','ollama','fixture',4096,${Date.now()})
      `
      const vector = JSON.stringify(Array.from({ length: 4096 }, (_, index) => (index === 0 ? 1 : 0)))
      await transaction`
        INSERT INTO app.embeddings(index_key,chunk_id,dimensions,embedding)
        VALUES('fixture',1,4096,${vector}::vector)
      `
      const [row] = await transaction`
        SELECT vector_dims(embedding) AS dimensions,embedding <=> ${vector}::vector AS distance
        FROM app.embeddings WHERE index_key='fixture'
      `
      expect(row.dimensions).toBe(4096)
      expect(row.distance).toBe(0)
    })
    await expect(
      asAccount(
        alice,
        transaction => transaction`
      UPDATE app.embeddings SET embedding='[1,2,3]'::vector WHERE index_key='fixture'
    `,
      ),
    ).rejects.toThrow()
  })
  it('stores draft JSON and attachment bytes without losing their structure', async () => {
    await asAccount(alice, async transaction => {
      await transaction`
        INSERT INTO app.mail_drafts(id,data,message_id,created_at,updated_at)
        VALUES('fixture',${transaction.json({ subject: 'Hej 👋', to: ['fixture@example.test'] })},
          'fixture@example.test',${Date.now()},${Date.now()})
      `
      const bytes = Buffer.from([0, 1, 128, 255])
      await transaction`
        INSERT INTO app.mail_draft_attachments(id,draft_id,filename,content_type,size,data,created_at)
        VALUES('fixture','fixture','fixture.bin','application/octet-stream',4,${bytes},${Date.now()})
      `
      const [row] = await transaction`
        SELECT d.data AS draft,a.data AS attachment FROM app.mail_drafts d
        JOIN app.mail_draft_attachments a USING(account_id) WHERE d.id='fixture'
      `
      expect(row.draft).toEqual({ subject: 'Hej 👋', to: ['fixture@example.test'] })
      expect(Buffer.from(row.attachment)).toEqual(bytes)
    })
  })
})

describe('Migration data changes', () => {
  it('never edit account rows with plain DELETE or UPDATE, which row security hides from the migrating role', () => {
    for (const migration of postgresMigrations) {
      // Function bodies ($$ … $$) run later with an account in context, so only top-level statements count.
      const statements = migration.sql.replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, '')
      expect(statements, migration.id).not.toMatch(/\b(?:DELETE\s+FROM|UPDATE)\s+app\./i)
    }
  })
})
