import 'dotenv/config'
import { SQL } from 'bun'
if (!process.argv.includes('--live')) {
  throw new Error('Real-data profiling requires --live; every query runs in a read-only transaction')
}
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const sql = new SQL(process.env.DATABASE_URL, {
  max: 1,
  connection: { search_path: 'app,public', timezone: 'UTC', application_name: 'postroom-query-profile' },
})
type Plan = {
  ['Node Type']: string
  ['Index Name']?: string
  ['Actual Rows']?: number
  ['Shared Hit Blocks']?: number
  ['Shared Read Blocks']?: number
  Plans?: Plan[]
}
function indexes(plan: Plan): string[] {
  return [
    ...new Set([...(plan['Index Name'] ? [plan['Index Name']] : []), ...(plan.Plans || []).flatMap(indexes)]),
  ]
}
try {
  const [account] = await sql`SELECT id FROM auth.accounts ORDER BY created_at LIMIT 1`
  if (!account) throw new Error('No account is available')
  await sql.begin('READ ONLY', async transaction => {
    await transaction`SELECT set_config('postroom.account_id',${account.id},true)`
    const queries = [
      {
        name: 'folder-page',
        text: `WITH page AS MATERIALIZED(SELECT m.id,m.account_id,m.mailbox_id,m.subject,m.sender,m.date,m.snippet,m.flags,m.attachments FROM messages m
      WHERE mailbox_id=(SELECT id FROM mailboxes WHERE path=$1) ORDER BY m.date DESC,m.id DESC LIMIT 50)
      SELECT p.*,b.path FROM page p JOIN mailboxes b ON b.account_id=p.account_id AND b.id=p.mailbox_id ORDER BY p.date DESC,p.id DESC`,
        parameters: ['Archive'],
      },
      {
        name: 'folder-counters',
        text: 'SELECT indexed_count,unread_count FROM mailboxes WHERE path=$1',
        parameters: ['Archive'],
      },
      {
        name: 'fulltext-count',
        text: "SELECT count(*) FROM public.postroom_search_ids(to_tsquery('simple',unaccent($1)))",
        parameters: ["'invoice':*"],
      },
      {
        name: 'fulltext-ranked-page',
        text: `WITH page AS MATERIALIZED(SELECT m.id,m.account_id,m.mailbox_id,m.subject,m.sender,m.date,m.snippet,m.flags,m.attachments,
      ts_rank_cd(m.search_document,to_tsquery('simple',unaccent($1))) AS rank FROM messages m
      WHERE m.id IN (SELECT id FROM public.postroom_search_ids(to_tsquery('simple',unaccent($1)))) ORDER BY rank DESC,m.id LIMIT 50)
      SELECT p.*,b.path FROM page p JOIN mailboxes b ON b.account_id=p.account_id AND b.id=p.mailbox_id ORDER BY p.rank DESC,p.id`,
        parameters: ["'invoice':*"],
      },
    ]
    for (const query of queries) {
      const rows = await transaction.unsafe(
        'EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + query.text,
        query.parameters,
      )
      const document = rows[0]['QUERY PLAN'][0]
      const plan = document.Plan as Plan
      console.log(
        JSON.stringify({
          query: query.name,
          executionMs: document['Execution Time'],
          planningMs: document['Planning Time'],
          rows: plan['Actual Rows'],
          hits: plan['Shared Hit Blocks'],
          reads: plan['Shared Read Blocks'],
          indexes: indexes(plan),
        }),
      )
    }
    const [vector] = await transaction`SELECT index_key,embedding::text AS value FROM embeddings LIMIT 1`
    if (vector) {
      await transaction
        .unsafe("SET LOCAL hnsw.iterative_scan='strict_order';SET LOCAL hnsw.ef_search=200")
        .simple()
      const rows = await transaction.unsafe(
        `EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) WITH candidates AS MATERIALIZED(
    SELECT chunk_id,embedding FROM embeddings WHERE account_id=$1::uuid AND index_key=$2
    ORDER BY binary_quantize(embedding)::bit(4096) <~> binary_quantize($3::vector)::bit(4096) LIMIT 1000)
    SELECT chunk_id,embedding <=> $3::vector AS distance FROM candidates ORDER BY distance LIMIT 50`,
        [account.id, vector.index_key, vector.value],
      )
      const document = rows[0]['QUERY PLAN'][0]
      const plan = document.Plan as Plan
      console.log(
        JSON.stringify({
          query: 'semantic-candidates-reranked',
          executionMs: document['Execution Time'],
          planningMs: document['Planning Time'],
          rows: plan['Actual Rows'],
          hits: plan['Shared Hit Blocks'],
          reads: plan['Shared Read Blocks'],
          indexes: indexes(plan),
        }),
      )
    }
  })
} finally {
  await sql.close()
}
