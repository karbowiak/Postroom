import { serviceOwnershipMigration } from '../server/database/postgres/0015-service-ownership'
import { tagPriorityMigration } from '../server/database/postgres/0021-tag-priority'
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
        INSERT INTO auth.accounts(id,email,server_key,credentials,created_at,data_key,password_hash)
        VALUES(${id},${`${id}@example.test`},'','encrypted fixture',${Date.now()},'wrapped fixture key','fixture password hash')
      `
      await asAccount(id, async tx => {
        await tx`INSERT INTO app.connected_accounts(id,provider,created_at,updated_at) VALUES(1,'imap',1,1)`
        await tx`INSERT INTO app.mail_accounts(id,connected_account_id,email,host,port,username,secret,created_at,updated_at)
          VALUES(1,1,'user@example.test','mail.example.test',993,'fixture','sealed',1,1)`
        await tx`INSERT INTO app.groupware_accounts(id,connected_account_id,kind,url,username,secret,created_at,updated_at)
          VALUES(1,1,'nextcloud','https://dav.example.test','fixture','sealed',1,1)`
        await tx`INSERT INTO app.dav_collections(connection_id,kind,url,name) VALUES(1,'calendar','https://dav.example.test/work','Work')`
      })
      await asAccount(
        id,
        transaction => transaction`
        INSERT INTO app.mailboxes(mail_account_id,id,path,name) VALUES(1,1,'INBOX','Inbox')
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
    const required = ['auth.accounts', 'auth.sessions', 'app.mailboxes', 'app.messages', 'app.dav_objects']
    const relations = await sql<{ name: string; primary_key: boolean }[]>`
      SELECT n.nspname||'.'||c.relname AS name,
        EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='p') AS primary_key
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname||'.'||c.relname = ANY(${required}::text[]) AND c.relkind IN ('r','p')
    `
    expect(relations.map(row => row.name).sort()).toEqual(required.sort())
    for (const relation of relations) expect(relation.primary_key, relation.name).toBe(true)
  })
  it('requires keys and service owners on populated tables and removes only retired settings', async () => {
    await sql`INSERT INTO auth.instance_settings(key,value) VALUES ('mail',''),('nextcloud',''),('ollama_origins',''),('signup','invite')`
    await sql.unsafe(serviceOwnershipMigration.sql).simple()
    const settings = await sql<{ key: string }[]>`SELECT key FROM auth.instance_settings`
    expect(settings.map(row => row.key)).toEqual(['signup'])
  })
  it('backfills 0021 under forced row security without changing saved priorities or bundle switches', async () => {
    await sql.unsafe(`ALTER TABLE app.mail_tags OWNER TO ${role}`)
    for (const id of [alice, bob]) {
      await asAccount(id, async tx => {
        await tx`ALTER TABLE app.mail_tags ALTER COLUMN priority DROP NOT NULL`
        await tx`INSERT INTO app.mail_tags(name,color,bundle,priority) VALUES
          ('fINANCE','blue',0,NULL),('Old Travel Name','sky',1,NULL),
          ('Custom','rose',0,NULL),('Purchases','amber',0,0),('Personal','red',1,NULL)`
      })
    }
    await asAccount(alice, async tx => {
      await tx.unsafe(tagPriorityMigration.sql).simple()
      const [current] = await tx`SELECT app.current_account() AS id`
      expect(current.id).toBe(alice)
    })
    for (const id of [alice, bob]) {
      await asAccount(id, async tx => {
        const rows = await tx<{ name: string; priority: number; bundle: number }[]>`
          SELECT name,priority,bundle FROM app.mail_tags ORDER BY id
        `
        expect(
          rows.map(row => ({
            name: String(row.name),
            priority: Number(row.priority),
            bundle: Number(row.bundle),
          })),
        ).toEqual([
          { name: 'fINANCE', priority: 60, bundle: 0 },
          { name: 'Old Travel Name', priority: 0, bundle: 1 },
          { name: 'Custom', priority: -10, bundle: 0 },
          { name: 'Purchases', priority: 0, bundle: 0 },
          { name: 'Personal', priority: 100, bundle: 1 },
        ])
      })
    }
  })
  it.each([
    ['auth.accounts', 'data_key'],
    ['app.mail_accounts', 'connected_account_id'],
    ['app.groupware_accounts', 'connected_account_id'],
    ['app.mailboxes', 'mail_account_id'],
    ['app.dav_collections', 'connection_id'],
  ])('refuses existing nulls in %s.%s during migration', async (table, column) => {
    await expect(
      sql.begin(async tx => {
        await tx.unsafe(`ALTER TABLE ${table} ALTER COLUMN ${column} DROP NOT NULL`)
        await tx.unsafe(`UPDATE ${table} SET ${column}=NULL`)
        await tx.unsafe(serviceOwnershipMigration.sql).simple()
      }),
    ).rejects.toThrow(`column "${column}" of relation "${table.split('.')[1]}" contains null values`)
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
    // Auth relations are managed by authentication code; queue.jobs is shared infrastructure.
    // Every account-owned base relation in app must enforce tenant isolation itself.
    const tables = await sql<
      {
        name: string
        enabled: boolean
        forced: boolean
        required_owner: boolean
        account_foreign_key: boolean
        primary_key_owner: boolean
        isolation_policy: boolean
        scoped_foreign_keys: boolean
      }[]
    >`
      SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
        a.attnotnull AS required_owner,
        EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='f'
          AND k.confrelid='auth.accounts'::regclass AND k.conkey=ARRAY[a.attnum]
          AND k.confdeltype='c') AS account_foreign_key,
        EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='p'
          AND a.attnum=ANY(k.conkey)) AS primary_key_owner,
        EXISTS(SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='account_isolation'
          AND p.polcmd='*' AND p.polpermissive AND p.polroles=ARRAY[0::oid]
          AND pg_get_expr(p.polqual,c.oid) ~ 'account_id.*app.current_account'
          AND p.polqual=p.polwithcheck) AS isolation_policy,
        NOT EXISTS(SELECT 1 FROM pg_constraint k
          JOIN pg_class target ON target.oid=k.confrelid
          JOIN pg_namespace ns ON ns.oid=target.relnamespace
          WHERE k.conrelid=c.oid AND k.contype='f' AND ns.nspname='app'
            AND NOT a.attnum=ANY(k.conkey)) AS scoped_foreign_keys
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='account_id' AND NOT a.attisdropped
      WHERE n.nspname='app' AND c.relkind IN ('r','p') AND NOT c.relispartition
      ORDER BY c.relname
    `
    expect(tables.map(table => table.name)).toContain('messages')
    for (const { name, ...invariants } of tables) {
      for (const [invariant, value] of Object.entries(invariants)) {
        expect(value, `${name}: ${invariant}`).toBe(true)
      }
    }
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
      INSERT INTO app.mailboxes(account_id,mail_account_id,path,name) VALUES(${bob},1,'forbidden','Forbidden')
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
      INSERT INTO app.mailboxes(mail_account_id,id,path,name) VALUES(1,99,'private','Private')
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
