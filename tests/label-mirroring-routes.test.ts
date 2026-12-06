import { testMailAccountId } from './helpers/accounts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defineEventHandler, readBody } from 'h3'
import { setRequestAccountResolver } from '../server/lib/account-context'
import { defaultAccount, authDb } from '../server/lib/accounts'
import {
  createMailAccount,
  currentMailAccount,
  updateMailAccount,
  getMailAccount,
} from '../server/lib/mail-accounts'
import { db } from '../server/lib/db'
import { accountJobKey, isPending } from '../server/lib/job-queue'
import { mailPreferences, saveMailPreferences } from '../server/lib/mail-preferences'
import { claimWork, enqueueWork } from '../server/lib/work-items'
import { listTags } from '../server/lib/tags'
import { validateInput } from '../server/utils/validation'
import { requestEvent } from './helpers/http'

vi.mock('@nuxtjs/mcp-toolkit/server', () => ({ defineMcpTool: (definition: unknown) => definition }))
const tools = import.meta.glob<{
  default: { handler: (input: Record<string, unknown>) => Promise<unknown> }
}>('../server/mcp/tools/mail-label-{change,retry}.ts', { eager: true })
const account = (await defaultAccount())!
const key = accountJobKey('mail:keywords', account.id)
const clearJob = () => authDb().prepare('DELETE FROM queue.jobs WHERE singleton_key=?').run(key)
function post(path: string, raw?: string) {
  const event = requestEvent(
    new Request('https://example.test/api/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    }),
  )
  if (raw !== undefined) Object.assign(event.node.req, { rawBody: Buffer.from(raw) })
  return event
}

beforeEach(async () => {
  vi.stubGlobal('defineEventHandler', defineEventHandler)
  vi.stubGlobal('readBody', readBody)
  vi.stubGlobal('validateInput', validateInput)
  setRequestAccountResolver(() => ({ accountId: account.id, mcpScopes: ['mail.write'] }))
  await clearJob()
  await db().exec('DELETE FROM work_items; DELETE FROM mailboxes')
})
afterEach(() => {
  setRequestAccountResolver(undefined)
  vi.unstubAllGlobals()
})

it.each(['API', 'MCP'])(
  '%s queues the account job on tag changes and retries, respecting disabled mirroring',
  async adapter => {
    const { default: change } = await import('../server/api/mail/tags.post')
    const { default: retry } = await import('../server/api/mail/labels/retry.post')
    const box = await db()
      .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
      .run(await testMailAccountId())
    const message = await db()
      .prepare(
        "INSERT INTO messages(mailbox_id,uid,date,content_hash,indexed_at) VALUES(?,1,now(),'fixture',now())",
      )
      .run(box.lastInsertRowid)
    const input = { tagId: (await listTags())[0]!.id, messageIds: [message.lastInsertRowid], action: 'apply' }
    const apply = () =>
      adapter === 'API'
        ? change(post('mail/tags', JSON.stringify(input)))
        : tools['../server/mcp/tools/mail-label-change.ts']!.default.handler(input)
    const preferences = await mailPreferences()
    await saveMailPreferences({ ...preferences, mirrorLabels: false })
    await apply()
    expect(await isPending(key)).toBe(false)
    await saveMailPreferences({ ...preferences, mirrorLabels: true })
    const changed = await apply()
    expect(changed).toMatchObject(adapter === 'API' ? { updated: 1 } : { structuredContent: { updated: 1 } })
    expect(await isPending(key)).toBe(true)
    await clearJob()
    await db().prepare("UPDATE work_items SET state='failed' WHERE kind='mirror'").run()
    const result =
      adapter === 'API'
        ? await retry(post('mail/labels/retry'))
        : await tools['../server/mcp/tools/mail-label-retry.ts']!.default.handler({})
    const status = { failed: 0, pending: 1 }
    expect(result).toMatchObject(adapter === 'API' ? status : { structuredContent: status })
    expect(await isPending(key)).toBe(true)
  },
)

it('only defaults to embedding retry when the body is omitted', async () => {
  const { default: retry } = await import('../server/api/queue/retry.post')
  await enqueueWork('embed', [{ key: 'fixture' }])
  await db().prepare("UPDATE work_items SET state='failed' WHERE kind='embed'").run()
  for (const raw of ['{', 'undefined', 'null', '{}', '{"kind":"invalid"}']) {
    await expect(retry(post('queue/retry', raw))).rejects.toMatchObject({ statusCode: 400 })
  }
  expect(await retry(post('queue/retry'))).toEqual({ retried: 1 })
})

it('reads a streamed queue retry body once and accepts a form with one work kind', async () => {
  const { default: retry } = await import('../server/api/queue/retry.post')
  const event = post('queue/retry')
  Object.assign(event.node.req, { rawBody: new Response('{"kind":"classify"}').body })
  expect(await retry(event)).toEqual({ retried: 0 })
  const form = post('queue/retry', 'kind=notify')
  form.node.req.headers['content-type'] = 'application/x-www-form-urlencoded'
  expect(await retry(form)).toEqual({ retried: 0 })
})

it('saves shared mail preferences without clearing either service folder override', async () => {
  const first = (await currentMailAccount())!
  const other = await createMailAccount({
    ...first,
    user: 'another@example.test',
    folders: { sent: 'Sent B' },
  })
  await updateMailAccount(first, { folders: { sent: 'Sent A' } })
  const { default: put } = await import('../server/api/settings/mail.put')
  const event = post('settings/mail', JSON.stringify({ signature: 'Shared signature' }))
  event.node.req.method = 'PUT'
  expect(await put(event)).toMatchObject({ signature: 'Shared signature', folders: { sent: 'Sent A' } })
  expect((await getMailAccount(first.id)).folders.sent).toBe('Sent A')
  expect((await getMailAccount(other.id)).folders.sent).toBe('Sent B')
})

it('queues accepted tags only when mirroring turns on', async () => {
  await db().prepare('DELETE FROM mail_annotations').run()
  const tagId = (await listTags())[0]!.id
  await db()
    .prepare(
      `INSERT INTO mail_annotations(identity,tag_id,source,state,updated_at)
       VALUES('mirror-accepted',?,'manual','accepted',?),('mirror-suggested',?,'ai','suggested',?)`,
    )
    .run(tagId, Date.now(), tagId, Date.now())
  const work = db().prepare(
    "SELECT subject,state,attempts,lease_token FROM work_items WHERE kind='mirror' AND subject LIKE 'mirror-%'",
  )

  await db().prepare("DELETE FROM app_settings WHERE key='mail.preferences'").run()
  expect(await saveMailPreferences({ markReadDelay: 8 })).toMatchObject({ mirrorLabels: true })
  await saveMailPreferences({ mirrorLabels: false })
  await saveMailPreferences({ mirrorLabels: false, sendDelay: 2 })
  expect(await work.all()).toEqual([])

  await saveMailPreferences({ mirrorLabels: true })
  expect(await work.all()).toEqual([
    { subject: 'mirror-accepted', state: 'queued', attempts: 0, lease_token: null },
  ])
  const [claimed] = await claimWork('mirror', 1)
  expect(claimed?.lease_token).toBeTruthy()

  await saveMailPreferences({ signature: 'Shared signature' })
  await saveMailPreferences({ mirrorLabels: true })
  expect(await work.all()).toEqual([
    { subject: 'mirror-accepted', state: 'running', attempts: 1, lease_token: claimed!.lease_token },
  ])
})

it('merges concurrent partial saves when mail settings still use their defaults', async () => {
  await db().prepare("DELETE FROM app_settings WHERE key='mail.preferences'").run()
  await Promise.all([saveMailPreferences({ markReadDelay: 8 }), saveMailPreferences({ sendDelay: 2 })])
  expect(await mailPreferences()).toMatchObject({ markReadDelay: 8, sendDelay: 2, mirrorLabels: true })
})
