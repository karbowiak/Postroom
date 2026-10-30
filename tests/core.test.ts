import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import Database from '../server/lib/sqlite'
import { db, hash, transaction } from '../server/lib/db'
import { migrateDatabase } from '../server/database/migrator'
import { authDb } from '../server/lib/accounts'
import { status } from '../server/lib/status'
import { databasePath } from '../server/lib/config'
import { ensureEmbeddingIndex } from '../server/lib/embedding-config'
import { indexChunks, claimJobs, completeJob, failJob } from '../server/lib/queue'
import { ftsQuery, getMail, searchMail } from '../server/lib/search'
import { calendarEvents } from '../server/lib/dav'
import { exchangeTokens, issueCode, resourceUrl, validateAuthorization } from '../server/lib/oauth'

vi.mock('../server/lib/embeddings', () => ({
  embed: async () => [[1, ...Array(1023).fill(0)]],
  embeddingState: () => ({ status: 'ready', error: null }),
}))
const { table: vectorTable } = ensureEmbeddingIndex()

beforeEach(() =>
  transaction(() => {
    for (const table of ['oauth_tokens', 'oauth_codes', 'oauth_clients']) {
      authDb().prepare(`DELETE FROM ${table}`).run()
    }
    for (const table of [vectorTable, 'mailboxes', 'dav_collections']) {
      db().prepare(`DELETE FROM ${table}`).run()
    }
  }),
)
afterAll(() => {
  db().close()
  rmSync(dirname(databasePath), { recursive: true, force: true })
})

function mail(subject: string, text: string, folder = 'INBOX') {
  db().prepare('INSERT OR IGNORE INTO mailboxes(path,name) VALUES(?,?)').run(folder, folder)
  const box = db().prepare('SELECT id FROM mailboxes WHERE path=?').get(folder) as { id: number }
  const id = Number(
    db()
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
      ).lastInsertRowid,
  )
  indexChunks(id, text)
  return id
}

describe('Search and local index integrity', () => {
  it('counts unread mail from cached flags and excludes empty mailboxes', () => {
    mail('Unread', 'Unread text')
    const seen = mail('Seen', 'Seen text')
    db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Seen', '\\Flagged']), seen)
    db().prepare("INSERT OR IGNORE INTO mailboxes(path,name) VALUES('Empty','Empty')").run()
    const boxes = status().mail.mailboxes
    expect(boxes.find(box => box.path === 'INBOX')).toMatchObject({ indexed: 2, unread: 1 })
    expect(boxes.find(box => box.path === 'Empty')).toMatchObject({ indexed: 0, unread: 0 })
  })
  it('migrates legacy IDs without losing rows or references and never reuses deleted IDs', () => {
    const legacy = new Database(':memory:')
    legacy.pragma('foreign_keys=ON')
    legacy.exec(
      `CREATE TABLE mailboxes(id INTEGER PRIMARY KEY,path TEXT); CREATE TABLE messages(id INTEGER PRIMARY KEY,mailbox_id INTEGER REFERENCES mailboxes(id),subject TEXT); CREATE INDEX legacy_subject ON messages(subject); INSERT INTO mailboxes VALUES(5,'INBOX'); INSERT INTO messages VALUES(9,5,'Preserved');`,
    )
    migrateDatabase(legacy, 'index', [
      { id: '0001_legacy_ids', foreignKeysOff: true, steps: [{ monotonicIds: ['mailboxes', 'messages'] }] },
    ])
    expect(legacy.prepare('SELECT * FROM messages').get()).toEqual({
      id: 9,
      mailbox_id: 5,
      subject: 'Preserved',
    })
    expect(legacy.pragma('foreign_key_check')).toEqual([])
    legacy.exec('DELETE FROM messages WHERE id=9')
    const next = legacy.prepare('INSERT INTO messages(mailbox_id,subject) VALUES(5,?)').run('New')
    expect(Number(next.lastInsertRowid)).toBeGreaterThan(9)
    expect(legacy.prepare("SELECT name FROM sqlite_master WHERE name='legacy_subject'").get()).toBeTruthy()
    legacy.close()
  })
  it('searches text with accents and treats FTS operators as literal words', async () => {
    mail('København', 'Aftale om café og betaling')
    expect((await searchMail({ query: 'cafe' })).total).toBe(1)
    expect(ftsQuery('" OR 1=1; DROP TABLE messages; --')).not.toContain(';')
    expect((await searchMail({ query: '"" OR (NOT) : *' })).total).toBe(0)
    expect((await searchMail({})).total).toBe(1)
  })
  it('updates and deletes FTS rows atomically with message content', async () => {
    const id = mail('One', 'oldkeyword')
    db().prepare('UPDATE messages SET text=? WHERE id=?').run('newkeyword', id)
    expect((await searchMail({ query: 'oldkeyword' })).total).toBe(0)
    expect((await searchMail({ query: 'newkeyword' })).total).toBe(1)
    db().prepare('DELETE FROM messages WHERE id=?').run(id)
    expect((await searchMail({ query: 'newkeyword' })).total).toBe(0)
  })
  it('filters vectors before ranking so a folder match cannot be hidden by other folders', async () => {
    const a = mail('A', 'alpha', 'INBOX')
    const b = mail('B', 'beta', 'Archive')
    const jobs = claimJobs(10)
    for (const job of jobs) {
      completeJob(job, [
        job.text === 'alpha' ? 1 : 0.8,
        job.text === 'alpha' ? 0 : 0.6,
        ...Array(1022).fill(0),
      ])
    }
    const result = await searchMail({ query: 'concept', mode: 'semantic', folder: 'Archive' })
    expect(result.messages.map(row => row.id)).toEqual([b])
    expect(result.messages.map(row => row.id)).not.toContain(a)
  })
  it('paginates long mail without dropping the remaining text', () => {
    const text = 'a'.repeat(25001)
    const id = mail('Long', text)
    const first = getMail(id, 0, 20000)
    const second = getMail(id, first.nextOffset!, 20000)
    expect(first.text + second.text).toBe(text)
    expect(second.nextOffset).toBe(null)
  })
  it('combines folder, unread, starred and attachment filters in the local index', async () => {
    const unread = mail('Inbox unread', 'local filter needle')
    const seen = mail('Inbox seen', 'local filter needle')
    const starred = mail('Inbox starred attachment', 'local filter needle')
    mail('Archive unread', 'local filter needle', 'Archive')
    db()
      .prepare('UPDATE messages SET flags=? WHERE id=?')
      .run(JSON.stringify(['\\Seen']), seen)
    db()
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
    const jobs = claimJobs(10)
    for (const job of jobs) completeJob(job, [1, ...Array(1023).fill(0)])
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
  it('prevents double claiming and recovers expired worker leases', () => {
    mail('Queue', 'persistent work')
    const [first] = claimJobs(1)
    expect(claimJobs(1)).toHaveLength(0)
    db().prepare('UPDATE jobs SET lease_until=0 WHERE id=?').run(first!.id)
    const [second] = claimJobs(1)
    expect(second!.id).toBe(first!.id)
    expect(second!.attempts).toBe(2)
    completeJob(first!, Array(1024).fill(0.1))
    expect((db().prepare(`SELECT COUNT(*) AS n FROM ${vectorTable}`).get() as any).n).toBe(0)
    completeJob(second!, Array(1024).fill(0.1))
    expect((db().prepare(`SELECT COUNT(*) AS n FROM ${vectorTable}`).get() as any).n).toBe(1)
  })
  it('retries with backoff and invalidates stale jobs when content changes', () => {
    const id = mail('Queue', 'old body')
    const [job] = claimJobs(1)
    failJob(job!, 'temporary failure')
    expect(claimJobs(1)).toHaveLength(0)
    indexChunks(id, 'replacement body')
    completeJob(job!, Array(1024).fill(0.1))
    expect((db().prepare(`SELECT COUNT(*) AS n FROM ${vectorTable}`).get() as any).n).toBe(0)
    expect(claimJobs(1)[0]!.text).toBe('replacement body')
  })
})

describe('OAuth PKCE and rotation', () => {
  function request() {
    authDb()
      .prepare('INSERT INTO oauth_clients VALUES(?,?,?,?)')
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
    const redirect = new URL(issueCode(validateAuthorization(p)))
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
  it('binds the code to PKCE and the registered redirect and prevents replay', () => {
    const { body, p } = request()
    expect(() => validateAuthorization({ ...p, redirect_uri: 'https://attacker.example/callback' })).toThrow()
    expect(() => exchangeTokens({ ...body, code_verifier: 'y'.repeat(64) })).toThrow()
    const tokens = exchangeTokens(body)
    expect(tokens.access_token).toBeTruthy()
    expect(() => exchangeTokens(body)).toThrow()
  })
  it('rotates refresh tokens and revokes the previous access token', () => {
    const { body } = request()
    const tokens = exchangeTokens(body)
    const refresh = {
      grant_type: 'refresh_token',
      client_id: body.client_id,
      refresh_token: tokens.refresh_token,
      resource: resourceUrl,
    }
    const next = exchangeTokens(refresh)
    expect(next.refresh_token).not.toBe(tokens.refresh_token)
    expect(
      authDb().prepare('SELECT 1 FROM oauth_tokens WHERE token_hash=?').get(hash(tokens.access_token)),
    ).toBeFalsy()
    expect(() => exchangeTokens(refresh)).toThrow()
    expect(() =>
      exchangeTokens({
        ...refresh,
        refresh_token: next.refresh_token,
        resource: 'https://other.example/mcp',
      }),
    ).toThrow()
  })
})

describe('Calendar recurrence exceptions', () => {
  it('applies moved and cancelled instances within the requested interval', () => {
    const collection = Number(
      db()
        .prepare(
          `INSERT INTO dav_collections(kind,url,name) VALUES('calendar','https://example.test/cal','Personal')`,
        )
        .run().lastInsertRowid,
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
    db()
      .prepare('INSERT INTO dav_objects(collection_id,url,data,synced_at) VALUES(?,?,?,?)')
      .run(collection, 'https://example.test/cal/one.ics', ics, new Date().toISOString())
    const result = calendarEvents('2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z')
    expect(result.warnings).toEqual([])
    expect(result.total).toBe(3)
    expect(result.events.find(e => e.summary === 'Moved')!.start).toBe('2026-10-08T12:00:00.000Z')
    expect(result.events.some(e => e.summary === 'Cancelled')).toBe(false)
    const movedOnly = calendarEvents('2026-10-08T11:30:00Z', '2026-10-08T12:30:00Z')
    expect(movedOnly.events.map(e => e.summary)).toEqual(['Moved'])
  })
})
