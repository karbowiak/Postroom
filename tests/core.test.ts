import { testMailAccountId, createTestGroupwareAccount } from './helpers/accounts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { db, hash, transaction } from '../server/lib/db'
import { authDb } from '../server/lib/accounts'
import { status } from '../server/lib/status'
import { ensureEmbeddingIndex } from '../server/lib/embedding-config'
import { indexChunks, claimJobs, completeJob, failJob } from '../server/lib/queue'
import { ftsQuery, getMail, searchMail } from '../server/lib/search'
import { calendarEvents, calendarOccurrence } from '../server/lib/calendar-expansion'
import { exchangeTokens, issueCode, resourceUrl, validateAuthorization } from '../server/lib/oauth'
vi.mock('../server/lib/embeddings', () => ({
  embed: async () => [[1, ...Array(1023).fill(0)]],
  embeddingState: () => ({ status: 'ready', error: null }),
}))
const { table: vectorTable } = await ensureEmbeddingIndex()
const davService = await createTestGroupwareAccount()
beforeEach(
  async () =>
    await transaction(async () => {
      for (const table of ['oauth_tokens', 'oauth_codes', 'oauth_clients']) {
        await authDb().prepare(`DELETE FROM ${table}`).run()
      }
      for (const table of [vectorTable, 'mailboxes', 'dav_collections']) {
        await db().prepare(`DELETE FROM ${table}`).run()
      }
    }),
)
async function mail(subject: string, text: string, folder = 'INBOX') {
  await db()
    .prepare('INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,?,?) ON CONFLICT DO NOTHING')
    .run(await testMailAccountId(), folder, folder)
  const box = (await db().prepare('SELECT id FROM mailboxes WHERE path=?').get(folder)) as {
    id: number
  }
  const id = Number(
    (
      await db()
        .prepare(
          `INSERT INTO messages(mailbox_id,uid,subject,sender,date,text,snippet,content_hash,indexed_at) VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          box.id,
          Math.floor(Math.random() * 1e8),
          subject,
          'Alex <alex@example.com>',
          '2026-10-15T12:00:00.000Z',
          text,
          text.slice(0, 100),
          hash(text),
          new Date().toISOString(),
        )
    ).lastInsertRowid,
  )
  await indexChunks(id, text)
  return id
}
describe('Search and local index integrity', () => {
  it('lets concurrent workers claim disjoint jobs without waiting for another worker', async () => {
    await mail('Parallel queue', 'fixture '.repeat(3000))
    const claims = await Promise.all(Array.from({ length: 4 }, () => claimJobs(4)))
    expect(claims.every(jobs => jobs.length === 4)).toBe(true)
    const ids = claims.flat().map(job => job.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
  it('counts unread mail from cached flags and excludes empty mailboxes', async () => {
    await mail('Unread', 'Unread text')
    const seen = await mail('Seen', 'Seen text')
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Seen', '\\Flagged']), seen)
    await db()
      .prepare(
        "INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'Empty','Empty') ON CONFLICT DO NOTHING",
      )
      .run(await testMailAccountId())
    const boxes = (await status()).mail.mailboxes
    expect(boxes.find(box => box.path === 'INBOX')).toMatchObject({ indexed: 2, unread: 1 })
    expect(boxes.find(box => box.path === 'Empty')).toMatchObject({ indexed: 0, unread: 0 })
  })
  it('searches text with accents and treats FTS operators as literal words', async () => {
    await mail('København', 'Aftale om café og betaling')
    expect((await searchMail({ query: 'cafe' })).total).toBe(1)
    expect(ftsQuery('" OR 1=1; DROP TABLE messages; --')).not.toContain(';')
    expect((await searchMail({ query: '"" OR (NOT) : *' })).total).toBe(0)
    expect((await searchMail({})).total).toBe(1)
  })
  it('updates and deletes FTS rows atomically with message content', async () => {
    const id = await mail('One', 'oldkeyword')
    await db().prepare('UPDATE messages SET text=? WHERE id=?').run('newkeyword', id)
    expect((await searchMail({ query: 'oldkeyword' })).total).toBe(0)
    expect((await searchMail({ query: 'newkeyword' })).total).toBe(1)
    await db().prepare('DELETE FROM messages WHERE id=?').run(id)
    expect((await searchMail({ query: 'newkeyword' })).total).toBe(0)
  })
  it('filters vectors before ranking so a folder match cannot be hidden by other folders', async () => {
    const a = await mail('A', 'alpha', 'INBOX')
    const b = await mail('B', 'beta', 'Archive')
    const jobs = await claimJobs(10)
    for (const job of jobs) {
      await completeJob(job, [
        job.text === 'alpha' ? 1 : 0.8,
        job.text === 'alpha' ? 0 : 0.6,
        ...Array(1022).fill(0),
      ])
    }
    const result = await searchMail({ query: 'concept', mode: 'semantic', folder: 'Archive' })
    expect(result.messages.map(row => row.id)).toEqual([b])
    expect(result.messages.map(row => row.id)).not.toContain(a)
  })
  it('paginates long mail without dropping the remaining text', async () => {
    const text = 'a'.repeat(25001)
    const id = await mail('Long', text)
    const first = await getMail(id, 0, 20000)
    const second = await getMail(id, first.nextOffset!, 20000)
    expect(first.text + second.text).toBe(text)
    expect(second.nextOffset).toBe(null)
  })
  it('combines folder, unread, starred and attachment filters in the local index', async () => {
    const unread = await mail('Inbox unread', 'local filter needle')
    const seen = await mail('Inbox seen', 'local filter needle')
    const starred = await mail('Inbox starred attachment', 'local filter needle')
    await mail('Archive unread', 'local filter needle', 'Archive')
    await db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Seen']), seen)
    await db()
      .prepare('UPDATE messages SET flags=?,attachments=? WHERE id=?')
      .run(JSON.stringify(['\\Flagged']), JSON.stringify([{ filename: 'invoice.pdf', size: 123 }]), starred)
    expect((await searchMail({ folder: 'INBOX', unread: true })).messages.map(row => row.id).sort()).toEqual(
      [unread, starred].sort(),
    )
    expect((await searchMail({ folder: 'INBOX', unread: false })).messages.map(row => row.id)).toEqual([seen])
    expect(
      (
        await searchMail({ folder: 'INBOX', query: 'needle', flagged: true, hasAttachments: true })
      ).messages.map(row => row.id),
    ).toEqual([starred])
    const jobs = await claimJobs(10)
    for (const job of jobs) await completeJob(job, [1, ...Array(1023).fill(0)])
    expect(
      (
        await searchMail({
          folder: 'INBOX',
          query: 'meaning',
          mode: 'semantic',
          flagged: true,
          hasAttachments: true,
        })
      ).messages.map(row => row.id),
    ).toEqual([starred])
  })
})
describe('Durable embedding jobs', () => {
  it('prevents double claiming and recovers expired worker leases', async () => {
    await mail('Queue', 'persistent work')
    const [first] = await claimJobs(1)
    expect(await claimJobs(1)).toHaveLength(0)
    await db().prepare('UPDATE work_items SET lease_until=0 WHERE id=?').run(first!.id)
    const [second] = await claimJobs(1)
    expect(second!.id).toBe(first!.id)
    expect(second!.attempts).toBe(2)
    await completeJob(first!, Array(1024).fill(0.1))
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM ${vectorTable}`).one<{ n: number }>()).n).toBe(0)
    await completeJob(second!, Array(1024).fill(0.1))
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM ${vectorTable}`).one<{ n: number }>()).n).toBe(1)
  })
  it('retries with backoff and invalidates stale jobs when content changes', async () => {
    const id = await mail('Queue', 'old body')
    const [job] = await claimJobs(1)
    await failJob(job!, 'temporary failure')
    expect(await claimJobs(1)).toHaveLength(0)
    await indexChunks(id, 'replacement body')
    await completeJob(job!, Array(1024).fill(0.1))
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM ${vectorTable}`).one<{ n: number }>()).n).toBe(0)
    expect((await claimJobs(1))[0]!.text).toBe('replacement body')
  })
})
describe('OAuth PKCE and rotation', () => {
  async function request() {
    await authDb()
      .prepare('INSERT INTO oauth_clients(id,name,redirects,created_at) VALUES(?,?,?,?)')
      .run('test-client', 'Test client', JSON.stringify(['http://localhost:12345/callback']), Date.now())
    const verifier = 'x'.repeat(64)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const p = {
      client_id: 'test-client',
      redirect_uri: 'http://localhost:12345/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: resourceUrl,
    }
    const redirect = new URL(await issueCode(await validateAuthorization(p)))
    return {
      body: {
        grant_type: 'authorization_code',
        client_id: p.client_id,
        redirect_uri: p.redirect_uri,
        resource: resourceUrl,
        code: redirect.searchParams.get('code')!,
        code_verifier: verifier,
      },
      p,
    }
  }
  it('binds the code to PKCE and the registered redirect and prevents replay', async () => {
    const { body, p } = await request()
    await expect(
      async () => await validateAuthorization({ ...p, redirect_uri: 'https://attacker.example/callback' }),
    ).rejects.toThrow()
    await expect(
      async () => await exchangeTokens({ ...body, code_verifier: 'y'.repeat(64) }),
    ).rejects.toThrow()
    const tokens = await exchangeTokens(body)
    expect(tokens.access_token).toBeTruthy()
    await expect(async () => await exchangeTokens(body)).rejects.toThrow()
  })
  it('rotates refresh tokens and revokes the previous access token', async () => {
    const { body } = await request()
    const tokens = await exchangeTokens(body)
    const refresh = {
      grant_type: 'refresh_token',
      client_id: body.client_id,
      refresh_token: tokens.refresh_token,
      resource: resourceUrl,
    }
    const next = await exchangeTokens(refresh)
    expect(next.refresh_token).not.toBe(tokens.refresh_token)
    expect(
      await authDb().prepare('SELECT 1 FROM oauth_tokens WHERE token_hash=?').get(hash(tokens.access_token)),
    ).toBeFalsy()
    await expect(async () => await exchangeTokens(refresh)).rejects.toThrow()
    await expect(
      async () =>
        await exchangeTokens({
          ...refresh,
          refresh_token: next.refresh_token,
          resource: 'https://other.example/mcp',
        }),
    ).rejects.toThrow()
  })
})
describe('Calendar recurrence exceptions', () => {
  it('applies moved and cancelled instances within the requested interval', async () => {
    const collection = Number(
      (
        await db()
          .prepare(
            `INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,'calendar','https://example.test/cal','Personal')`,
          )
          .run(davService.id)
      ).lastInsertRowid,
    )
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:weekly',
      'DTSTART:20261001T100000Z',
      'DTEND:20261001T110000Z',
      'RRULE:FREQ=WEEKLY;COUNT=4',
      'SUMMARY:Weekly',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:weekly',
      'RECURRENCE-ID:20261008T100000Z',
      'DTSTART:20261008T120000Z',
      'DTEND:20261008T130000Z',
      'SUMMARY:Moved',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:weekly',
      'RECURRENCE-ID:20261015T100000Z',
      'DTSTART:20261015T100000Z',
      'DTEND:20261015T110000Z',
      'STATUS:CANCELLED',
      'SUMMARY:Cancelled',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')
    await db()
      .prepare('INSERT INTO dav_objects(collection_id,url,data,synced_at) VALUES(?,?,?,?)')
      .run(collection, 'https://example.test/cal/one.ics', ics, new Date().toISOString())
    const result = await calendarEvents('2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z')
    expect(result.warnings).toEqual([])
    expect(result.total).toBe(3)
    expect(result.events.find(e => e.summary === 'Moved')!.start).toBe('2026-10-08T12:00:00.000Z')
    expect(result.events.some(e => e.summary === 'Cancelled')).toBe(false)
    const movedOnly = await calendarEvents('2026-10-08T11:30:00Z', '2026-10-08T12:30:00Z')
    expect(movedOnly.events.map(e => e.summary)).toEqual(['Moved'])
    const moved = movedOnly.events[0]!
    expect(await calendarOccurrence(moved.id)).toEqual(moved)
    await expect(calendarOccurrence(`${moved.objectId}:2026-10-15T10:00:00Z`)).rejects.toMatchObject({
      statusCode: 404,
    })
    await expect(calendarOccurrence(`${moved.objectId}:invalid`)).rejects.toMatchObject({ statusCode: 400 })
  })
})
