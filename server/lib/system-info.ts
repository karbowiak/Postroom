import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cpus, totalmem } from 'node:os'
import { db } from './db'
import { queueStatus } from './queue'
import { postgresInfo } from './postgres-info'
import type { SystemInfo } from '../../shared/system-info'
import pkg from '../../package.json'
const startedAt = Date.now()
/** The checked-out commit, read straight from .git so no process is spawned. Null in packaged builds. */
function gitCommit() {
  try {
    const head = readFileSync(join(process.cwd(), '.git', 'HEAD'), 'utf8').trim()
    if (!head.startsWith('ref: ')) return { sha: head.slice(0, 12), branch: null }
    const ref = head.slice(5)
    const loose = join(process.cwd(), '.git', ref)
    let sha = existsSync(loose) ? readFileSync(loose, 'utf8').trim() : ''
    if (!sha) {
      const packed = readFileSync(join(process.cwd(), '.git', 'packed-refs'), 'utf8')
      sha =
        packed
          .split('\n')
          .find(line => line.endsWith(` ${ref}`))
          ?.split(' ')[0] || ''
    }
    return sha ? { sha: sha.slice(0, 12), branch: ref.replace('refs/heads/', '') } : null
  } catch {
    return null
  }
}
async function scalar(sql: string) {
  try {
    return Object.values((await db().prepare(sql).get()) as Record<string, unknown>)[0]
  } catch {
    return null
  }
}
const count = async (sql: string) => Number(await scalar(sql)) || 0
/** Versions, storage and counts for Settings → System and About. Nothing here is secret. */
export async function systemInfo(): Promise<SystemInfo> {
  const diagnostics = await postgresInfo()
  const queue = await queueStatus()
  const vectors = queue.done
  const dependencies = pkg.dependencies as Record<string, string>
  const version = (name: string) => dependencies[name]?.replace(/^[^\d]*/, '') || null
  return {
    app: { name: 'Postroom', version: pkg.version, commit: gitCommit() },
    runtime: {
      name: process.versions.bun ? 'Bun' : 'Node.js',
      version: process.versions.bun || process.versions.node,
      platform: `${process.platform} ${process.arch}`,
      cpus: cpus().length,
      memory: { rss: process.memoryUsage().rss, total: totalmem() },
      startedAt,
      uptime: Math.round(process.uptime()),
    },
    engines: {
      postgres: diagnostics.postgres.version,
      pgvector: diagnostics.postgres.extensions.find(item => item.name === 'vector')?.version || null,
    },
    ...diagnostics,
    counts: {
      messages: await count('SELECT coalesce(sum(indexed_count),0)::bigint FROM mailboxes'),
      mailboxes: await count('SELECT COUNT(*) FROM mailboxes'),
      chunks: await count('SELECT COUNT(*) FROM chunks'),
      vectors,
      waiting: queue.queued + queue.running + queue.retry,
      tags: await count('SELECT COUNT(*) FROM mail_tags'),
      tagged: await count("SELECT COUNT(DISTINCT identity) FROM mail_annotations WHERE state='accepted'"),
      calendars: await count("SELECT COUNT(*) FROM dav_collections WHERE kind='calendar'"),
      addressBooks: await count("SELECT COUNT(*) FROM dav_collections WHERE kind='contacts'"),
      events: await count(
        "SELECT COUNT(*) FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.kind='calendar'",
      ),
      contacts: await count(
        "SELECT COUNT(*) FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.kind='contacts'",
      ),
      aiRequests: await count(
        `SELECT COUNT(*) FROM ai_requests WHERE created_at>=${Date.now() - 30 * 86400000}`,
      ),
    },
    stack: [
      { name: 'Nuxt', version: version('nuxt') },
      { name: 'Nuxt UI', version: version('@nuxt/ui') },
      { name: 'Pinia Colada', version: version('@pinia/colada') },
      {
        name: 'PostgreSQL',
        version: diagnostics.postgres.version,
      },
      {
        name: 'pgvector',
        version: diagnostics.postgres.extensions.find(item => item.name === 'vector')?.version || null,
      },
      { name: 'ImapFlow', version: version('imapflow') },
      { name: 'Nodemailer', version: version('nodemailer') },
      { name: 'tsdav', version: version('tsdav') },
      { name: 'ical.js', version: version('ical.js') },
      { name: 'MCP toolkit', version: version('@nuxtjs/mcp-toolkit') },
      { name: 'Zod', version: version('zod') },
    ],
  }
}
