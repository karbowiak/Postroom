import { db } from './db'
import { databaseAccountId } from './postgres'
import type { SystemInfo } from '../../shared/system-info'

type Storage = SystemInfo['storage']
type Relation = {
  schema: 'app' | 'auth'
  name: string
  data: number
  indexes: number
  rows: number
  vector: boolean
}
type Plan = { Plan: { 'Plan Rows': number } }
const cache = new Map<string, { expires: number; pending: Promise<Storage> }>()
const maxAge = 5 * 60_000

function relationName(relation: Relation) {
  if (!['app', 'auth'].includes(relation.schema) || !/^[a-z_][a-z0-9_]*$/.test(relation.name)) {
    throw new Error('Unexpected storage relation')
  }
  return `"${relation.schema}"."${relation.name}"`
}
async function estimateRelation(relation: Relation, accountId: string) {
  const table = relationName(relation)
  const predicate =
    relation.schema === 'auth' && relation.name === 'accounts'
      ? 'id=?::uuid'
      : relation.name === 'browser_sessions'
        ? 'session_hash IN(SELECT token_hash FROM auth.sessions WHERE account_id=?::uuid)'
        : 'account_id=?::uuid'
  // An indexed existence probe prevents PostgreSQL's minimum row estimate of one
  // from allocating other users' storage to an empty account.
  const present = await db().prepare(`SELECT 1 FROM ${table} WHERE ${predicate} LIMIT 1`).get(accountId)
  if (!present) return { relation, fraction: 0 }
  const plan = await db()
    .prepare(`EXPLAIN(FORMAT JSON) SELECT 1 FROM ${table} WHERE ${predicate}`)
    .one<{ 'QUERY PLAN': string }>(accountId)
  const estimated = (JSON.parse(plan['QUERY PLAN']) as Plan[])[0]!.Plan['Plan Rows']
  return { relation, fraction: Math.min(1, estimated / Math.max(estimated, relation.rows, 1)) }
}
async function estimateStorage(accountId: string): Promise<Storage> {
  const relations = await db()
    .prepare(
      `SELECT n.nspname AS schema,c.relname AS name,
    pg_table_size(c.oid) AS data,pg_indexes_size(c.oid) AS indexes,
    greatest(c.reltuples,coalesce(s.n_live_tup,0),0)::double precision AS rows,
    c.oid IN(SELECT relid FROM pg_partition_tree('app.embeddings')) AS vector
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_stat_all_tables s ON s.relid=c.oid WHERE c.relkind='r' AND
    (n.nspname='app' OR (n.nspname='auth' AND c.relname IN
    ('accounts','sessions','browser_sessions','api_tokens','oauth_codes','oauth_tokens','push_subscriptions')))`,
    )
    .all<Relation>()
  const estimates = []
  for (let offset = 0; offset < relations.length; offset += 4) {
    estimates.push(
      ...(await Promise.all(
        relations.slice(offset, offset + 4).map(relation => estimateRelation(relation, accountId)),
      )),
    )
  }
  const storage: Storage = { database: 0, data: 0, indexes: 0, vectors: 0, registry: 0, estimated: true }
  for (const { relation, fraction } of estimates) {
    const data = Math.round(relation.data * fraction)
    const indexes = Math.round(relation.indexes * fraction)
    if (relation.vector) {
      storage.vectors += data + indexes
    } else if (relation.schema === 'auth') {
      storage.registry += data + indexes
    } else {
      storage.data += data
      storage.indexes += indexes
    }
  }
  storage.database = storage.data + storage.indexes + storage.vectors + storage.registry
  return storage
}
/** Account-filtered planner estimates and indexed probes, never ANALYZE or full data scans. */
export function accountStorage(): Promise<Storage> {
  const accountId = databaseAccountId()!
  const previous = cache.get(accountId)
  if (previous && previous.expires > Date.now()) return previous.pending
  if (cache.size >= 100) cache.delete(cache.keys().next().value!)
  const entry = { expires: Date.now() + maxAge, pending: estimateStorage(accountId) }
  cache.set(accountId, entry)
  void entry.pending.catch(() => {
    if (cache.get(accountId) === entry) cache.delete(accountId)
  })
  return entry.pending
}
