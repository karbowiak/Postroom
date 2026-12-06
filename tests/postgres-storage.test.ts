import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { requestEvent } from './helpers/http'
import { rateLimit } from '../server/lib/auth'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { postgres } from '../server/lib/postgres'
import { getMail } from '../server/lib/search'
describe('PostgreSQL storage and scoped search', () => {
  it('indexes foreign-key lookups by account and referenced object for bounded cascading cleanup', async () => {
    // Embedding dimensions further constrain an already unique (account,index_key).
    // Its existing PK covers that lookup; a second index including dimensions would be redundant.
    const missing = await postgres()`
      SELECT n.nspname AS schema,t.relname AS table,c.conname AS constraint
      FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
      JOIN pg_namespace n ON n.oid=t.relnamespace
      WHERE c.contype='f' AND c.conparentid=0 AND n.nspname IN ('app','auth')
      AND NOT EXISTS(
        SELECT 1 FROM pg_index i JOIN pg_class ix ON ix.oid=i.indexrelid
        JOIN pg_am am ON am.oid=ix.relam
        WHERE i.indrelid=c.conrelid AND i.indisvalid AND i.indisready
          AND i.indpred IS NULL AND am.amname='btree'
          AND i.indnkeyatts>=least(cardinality(c.conkey),2)
          AND (i.indkey::smallint[])[0:least(cardinality(c.conkey),2)-1]
            @> c.conkey[1:least(cardinality(c.conkey),2)]
      ) ORDER BY 1,2,3
    `
    expect([...missing]).toEqual([])
  })
  it('increments the shared request limiter and enforces its threshold', async () => {
    const event = requestEvent(new Request('http://localhost:3010/'))
    const namespace = 'storage-fixture-' + randomUUID()
    await rateLimit(event, namespace, 1)
    await expect(rateLimit(event, namespace, 1)).rejects.toMatchObject({ statusCode: 429 })
  })
  it('keeps full-text matching inside the active account and denies an empty context', async () => {
    const accounts = []
    for (const name of ['alice', 'bob']) {
      const account = await createTestAccount({
        host: 'mail.example.test',
        port: 993,
        user: name + '-search@example.test',
        password: 'fixture',
      })
      accounts.push(account)
      await withAccount(account.id, async () => {
        const box = await db()
          .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
          .run(await testMailAccountId())
        await db()
          .prepare(
            'INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,1,?,now(),?,?,now())',
          )
          .run(box.lastInsertRowid, name + ' private', 'secretword' + name, hash(name))
      })
    }
    for (const [index, account] of accounts.entries()) {
      await withAccount(account.id, async () => {
        const own = index === 0 ? 'secretwordalice' : 'secretwordbob'
        const other = index === 0 ? 'secretwordbob' : 'secretwordalice'
        expect(
          await db().prepare("SELECT id FROM public.postroom_search_ids(to_tsquery('simple',?))").all(own),
        ).toHaveLength(1)
        expect(
          await db().prepare("SELECT id FROM public.postroom_search_ids(to_tsquery('simple',?))").all(other),
        ).toEqual([])
      })
    }
    const rows =
      await postgres()`SELECT id FROM public.postroom_search_ids(to_tsquery('simple','secretwordalice'))`
    expect(rows).toHaveLength(0)
    const [privileges] = await postgres()`SELECT
      has_column_privilege('postroom_search','app.messages','search_document','SELECT') AS search,
      has_column_privilege('postroom_search','app.messages','text','SELECT') AS body,
      has_column_privilege('postroom_search','auth.accounts','credentials','SELECT') AS credentials,
      (SELECT rolcanlogin FROM pg_roles WHERE rolname='postroom_search') AS login`
    expect(privileges).toMatchObject({ search: true, body: false, credentials: false, login: false })
  })
  it('round-trips NULs and existing escape characters through text and JSONB', async () => {
    const raw = 'before\0middle\uE000\uE001after'
    const box = await db()
      .prepare('INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,?,?)')
      .run(await testMailAccountId(), 'nul-' + randomUUID(), 'NUL fixture')
    const message = await db()
      .prepare(
        'INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,1,?,now(),?,?,now())',
      )
      .run(box.lastInsertRowid, raw, raw, hash(raw))
    const stored = await getMail(message.lastInsertRowid)
    expect(stored.subject).toBe(raw)
    expect(stored.text).toBe(raw)
    const data = { subject: raw, nested: { [raw]: [raw, null, 42] } }
    await db()
      .prepare(
        "INSERT INTO mail_drafts(id,data,message_id,created_at,updated_at) VALUES('nul-fixture',?,'fixture',1,1)",
      )
      .run(JSON.stringify(data))
    const row = await db()
      .prepare("SELECT data FROM mail_drafts WHERE id='nul-fixture'")
      .one<{ data: string }>()
    expect(JSON.parse(row.data)).toEqual(data)
  })
})
