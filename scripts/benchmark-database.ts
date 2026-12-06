import { SQL } from 'bun'
import { createHash, randomBytes } from 'node:crypto'
import { createUserKey, sealSecret, forgetUserKey } from '../server/lib/secret-box'
import { hashPassword } from '../server/lib/users'
import { provisionDatabase } from './lib/provision-postgres'
import { migratePostgres } from '../server/database/postgres/migrator'
if (!process.argv.includes('--run')) {
  throw new Error('Use --run to create and remove a disposable synthetic benchmark database')
}
const value = (name: string, fallback: number) => {
  const index = process.argv.indexOf(name)
  return index < 0 ? fallback : Number(process.argv[index + 1])
}
const count = value('--rows', 1_000_000)
const accounts = value('--accounts', 100)
if (
  !Number.isInteger(count) ||
  count < 10 ||
  count > 5_000_000 ||
  !Number.isInteger(accounts) ||
  accounts < 3 ||
  accounts > 1000
) {
  throw new Error('Invalid benchmark dimensions')
}
if (!process.env.DATABASE_ADMIN_URL || !process.env.POSTROOM_DATABASE_PASSWORD) {
  throw new Error('An administrative URL and application password are required')
}
const name = 'postroom_benchmark_' + randomBytes(8).toString('hex')
const admin = new SQL(process.env.DATABASE_ADMIN_URL, { max: 1 })
let target: SQL | undefined
let application: SQL | undefined
try {
  await admin.unsafe('CREATE DATABASE ' + name + ' OWNER postroom_app')
  const adminUrl = new URL(process.env.DATABASE_ADMIN_URL)
  adminUrl.pathname = '/' + name
  const applicationUrl = new URL(adminUrl)
  applicationUrl.username = 'postroom_app'
  applicationUrl.password = process.env.POSTROOM_DATABASE_PASSWORD
  await provisionDatabase(adminUrl.href, process.env.POSTROOM_DATABASE_PASSWORD)
  target = new SQL(adminUrl.href, { max: 1 })
  application = new SQL(applicationUrl.href, { max: 1 })
  await migratePostgres(application)
  await application
    .unsafe(
      'GRANT USAGE ON SCHEMA app TO postroom_search;GRANT SELECT(account_id,id,search_document) ON app.messages TO postroom_search',
    )
    .simple()
  const passwordHash = await hashPassword(randomBytes(32).toString('hex'))
  for (let n = 1; n <= accounts; n++) {
    // Match the deterministic UUIDs used by the query workload.
    const hex = createHash('md5')
      .update('benchmark-' + n)
      .digest('hex')
    const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join(
      '-',
    )
    const email = `benchmark-${n}@example.test`
    const key = createUserKey(id)
    const credentials = await sealSecret(id, 'credentials', '{}')
    const secret = await sealSecret(id, 'mail:1', 'benchmark')
    await target`INSERT INTO auth.accounts(id,email,data_key,credentials,created_at,server_key,password_hash,password_changed_at)
      VALUES(${id},${email},${key},${credentials},${n},'',${passwordHash},${n})`
    await target`INSERT INTO app.connected_accounts(account_id,id,provider,created_at,updated_at)
      VALUES(${id},1,'imap',1,1)`
    await target`INSERT INTO app.mail_accounts(account_id,id,email,host,port,username,secret,created_at,updated_at,connected_account_id)
      VALUES(${id},1,${email},'mail.example.test',993,${email},${secret},1,1,1)`
    forgetUserKey(id)
  }
  await target`INSERT INTO app.mailboxes(account_id,id,mail_account_id,path,name,remote_count,synced_at)
  SELECT a.id,b.id,1,b.name,b.name,0,now() FROM auth.accounts a CROSS JOIN(VALUES(1,'INBOX'),(2,'Archive')) b(id,name)`
  const started = performance.now()
  for (let start = 1; start <= count; start += 100_000) {
    const end = Math.min(count, start + 99_999)
    await target`INSERT INTO app.messages(account_id,id,mailbox_id,uid,message_id,subject,sender,recipients,date,text,snippet,flags,attachments,content_hash,indexed_at)
   SELECT md5('benchmark-'||CASE WHEN n<=10 THEN 1 WHEN n<=${Math.floor(count / 2) + 10} THEN 2 ELSE 3+mod(n,${accounts - 2}) END)::uuid,
    n,CASE WHEN n<=10 OR mod(n,100)=0 THEN 1 ELSE 2 END,n,'<benchmark-'||n||'@example.test>',
    CASE WHEN mod(n,10)=0 THEN 'Invoice '||n ELSE 'Project update '||n END,
    'sender-'||mod(n,200)||'@example.test','recipient@example.test',
    timestamptz '2026-01-01 00:00:00+00'+n*interval '1 second',
    CASE WHEN mod(n,10)=0 THEN 'Synthetic invoice receipt and payment. ' ELSE 'Synthetic project discussion and meeting. ' END||'reference'||n,
    'Synthetic preview',CASE WHEN mod(n,4)=0 THEN '[]'::jsonb ELSE jsonb_build_array(chr(92)||'Seen') END,
    '[]'::jsonb,md5(n::text),now() FROM generate_series(${start},${end}) n`
    console.log(JSON.stringify({ seeded: end, rows: count, accounts }))
  }
  await target`INSERT INTO app.chunks(account_id,id,message_id,ordinal,text,content_hash)
  SELECT account_id,id,id,0,'Synthetic queue chunk',content_hash FROM app.messages WHERE id<=200000`
  await target`INSERT INTO app.work_items(account_id,kind,item_key,scope,ref,state,available_at,created_at,updated_at)
  SELECT account_id,'embed','benchmark:'||id,'benchmark',id,CASE WHEN mod(id,5)<3 THEN 'done' ELSE 'queued' END,1,1,1 FROM app.chunks`
  await target.unsafe('VACUUM(ANALYZE,FREEZE,INDEX_CLEANUP OFF)')
  console.log(JSON.stringify({ seedMs: Math.round(performance.now() - started) }))
  for (const number of [1, 2, 3]) {
    await application.begin('READ ONLY', async transaction => {
      await transaction`SELECT set_config('postroom.account_id',md5('benchmark-'||${number})::uuid::text,true)`
      const queries = [
        {
          name: 'inbox-first-page',
          query: `WITH page AS MATERIALIZED(
      SELECT id,account_id,mailbox_id,subject,date FROM app.messages
      WHERE mailbox_id=(SELECT id FROM app.mailboxes WHERE path='INBOX')
      ORDER BY date DESC,id DESC LIMIT 50)
      SELECT p.id,p.subject,p.date,b.path FROM page p JOIN app.mailboxes b ON b.account_id=p.account_id AND b.id=p.mailbox_id ORDER BY p.date DESC,p.id DESC`,
        },
        { name: 'folder-counters', query: 'SELECT sum(indexed_count),sum(unread_count) FROM app.mailboxes' },
        {
          name: 'fulltext-rare',
          query: "SELECT count(*) FROM public.postroom_search_ids(to_tsquery('simple','reference900000'))",
        },
        {
          name: 'fulltext-common',
          query: "SELECT count(*) FROM public.postroom_search_ids(to_tsquery('simple','invoice'))",
        },
        {
          name: 'ready-queue',
          query:
            "SELECT id FROM app.work_items WHERE kind='embed' AND scope='benchmark' AND state IN('queued','retry') AND available_at<=2 ORDER BY available_at,id LIMIT 32",
        },
      ]
      for (const query of queries) {
        const rows = await transaction.unsafe('EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ' + query.query)
        const document = rows[0]['QUERY PLAN'][0]
        const indexes = (node: Record<string, unknown>): string[] => [
          ...(node['Index Name'] ? [String(node['Index Name'])] : []),
          ...((node.Plans || []) as Record<string, unknown>[]).flatMap(indexes),
        ]
        console.log(
          JSON.stringify({
            account: number,
            query: query.name,
            executionMs: document['Execution Time'],
            planningMs: document['Planning Time'],
            rows: document.Plan['Actual Rows'],
            indexes: [...new Set(indexes(document.Plan))],
          }),
        )
      }
    })
  }
} finally {
  await Promise.allSettled([target?.close(), application?.close()])
  try {
    await admin.unsafe('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)')
  } finally {
    await admin.close()
  }
}
