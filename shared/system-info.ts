export type DatabaseActivity = {
  calls: number
  failed: number
  active: number
  peak: number
  totalTimeMs: number
  meanTimeMs: number | null
  maxTimeMs: number | null
  since: string
}
export type PostgresInfo = {
  version: string
  driver: 'Bun.SQL'
  poolLimit: number
  activity: DatabaseActivity
  extensions: { name: string; version: string }[]
  migrations: { applied: number; pending: number; lastAppliedAt: string | null }
}

/** Aggregate diagnostics only: never include connection URLs, credentials or SQL text. */
export type SystemInfo = {
  app: { name: string; version: string; commit: { sha: string; branch: string | null } | null }
  runtime: {
    name: string
    version: string
    platform: string
    cpus: number
    memory: { rss: number; total: number }
    startedAt: number
    uptime: number
  }
  engines: { postgres: string | null; pgvector: string | null }
  postgres: PostgresInfo
  storage: {
    database: number
    data: number
    indexes: number
    registry: number
    vectors: number
    estimated: true
  }
  counts: Record<
    | 'messages'
    | 'mailboxes'
    | 'chunks'
    | 'vectors'
    | 'waiting'
    | 'tags'
    | 'tagged'
    | 'calendars'
    | 'addressBooks'
    | 'events'
    | 'contacts'
    | 'aiRequests',
    number
  >
  stack: { name: string; version: string | null }[]
}

/** Administration → System: the database as a whole and each user's share. */
export interface InstanceUsage {
  database: number
  totals: { users: number; messages: number; accounts: number }
  users: {
    id: string
    email: string
    name: string | null
    role: string
    disabled: boolean
    messages: number
    mailAccounts: number
    groupwareAccounts: number
    items: number
    storage: number
  }[]
}
