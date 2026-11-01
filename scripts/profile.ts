import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import { hash } from '../server/lib/db'
import { authDb, defaultAccount } from '../server/lib/accounts'
import { randomToken } from '../server/lib/auth'
import { initializeScriptDatabase, closePostgres } from './lib/database-runtime'

await initializeScriptDatabase()

// A short-lived local diagnostic session avoids contacting IMAP while timing views.
const token = randomToken()
const base = process.env.POSTROOM_TEST_URL || 'http://localhost:3010'
await authDb()
  .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
  .run(hash(token), (await defaultAccount())!.id, (await defaultAccount())!.email, Date.now() + 60_000)
try {
  for (const path of [
    '/api/auth/session',
    '/api/status',
    '/api/mail?folder=INBOX&limit=50',
    '/api/mail?folder=INBOX&unread=true',
    '/api/mail?folder=INBOX&flagged=true',
    '/api/mail?folder=INBOX&hasAttachments=true',
    '/mail/inbox',
  ]) {
    const started = performance.now()
    const response = await fetch(base + path, {
      headers: { Cookie: `imapmcp_session=${token}` },
      signal: AbortSignal.timeout(20_000),
    })
    assert.equal(response.status, 200, path)
    const body = await response.text()
    if (path === '/api/status') {
      const state = JSON.parse(body)
      assert.equal(state.runtime.name, 'Bun', 'The server worker must run Bun')
      console.log(
        JSON.stringify({
          runtime: state.runtime,
          mailIndexed: state.mail.messages,
          remoteMessages: state.mail.remoteMessages,
          embeddingStatus: state.embeddings.status,
          embeddingQueue: state.embeddings.queue,
        }),
      )
    }
    if (path === '/mail/inbox') {
      assert.ok(body.includes('data-mail-folder="INBOX"'), 'Default folder must be Inbox')
      assert.ok(!body.includes('Sign in to continue'), 'SSR must forward the authenticated session')
      assert.ok(body.includes('Search mail, calendar and contacts'), 'Navigation includes global search')
      assert.ok(body.includes('Filter messages'), 'Mail filters are present')
      assert.ok(body.includes('class="message-list'), 'Inbox messages render on the server')
    }
    console.log(
      JSON.stringify({
        path,
        status: response.status,
        ms: Math.round(performance.now() - started),
        bytes: Buffer.byteLength(body),
      }),
    )
  }
} finally {
  await authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(hash(token))
  await closePostgres()
}
