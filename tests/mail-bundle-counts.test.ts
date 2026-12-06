import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { defineEventHandler, getQuery } from 'h3'
import { defaultAccount } from '../server/lib/accounts'
import { setRequestAccountResolver } from '../server/lib/account-context'
import { listMailAccounts } from '../server/lib/mail-accounts'
import { createDraft } from '../server/lib/mail-draft-create'
import { db } from '../server/lib/db'
import { changeTags, listTags } from '../server/lib/tags'
import { validateInput } from '../server/utils/validation'
import { requestEvent } from './helpers/http'
import labels from '../server/mcp/tools/mail-labels-selection'

vi.mock('@nuxtjs/mcp-toolkit/server', () => ({ defineMcpTool: (definition: unknown) => definition }))

beforeAll(() => {
  vi.stubGlobal('defineEventHandler', defineEventHandler)
  vi.stubGlobal('getQuery', getQuery)
  vi.stubGlobal('validateInput', validateInput)
})
afterAll(() => {
  vi.unstubAllGlobals()
  setRequestAccountResolver(undefined)
})

it('counts the same tagged messages through the API and MCP for each mailbox scope', async () => {
  const { default: bundles } = await import('../server/api/mail/bundles.get')
  const user = (await defaultAccount())!
  setRequestAccountResolver(() => ({ accountId: user.id, mcpScopes: ['mail.read'] }))
  const accountId = (await listMailAccounts())[0]!.id
  const tagId = (await listTags())[0]!.id
  const draft = await createDraft()
  for (const folder of ['Drafts', 'Outbox', 'Sent']) {
    const box = await db()
      .prepare('INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,?,?)')
      .run(accountId, folder, folder)
    for (const [index, identity] of [draft.messageId, `<${folder}@example.test>`].entries()) {
      const row = await db()
        .prepare(
          'INSERT INTO messages(mailbox_id,uid,message_id,content_hash,indexed_at,date) VALUES(?,?,?,?,?,?)',
        )
        .run(box.lastInsertRowid, index + 1, identity, folder + index, 'now', '2026-12-01')
      await changeTags({ messageIds: [Number(row.lastInsertRowid)], tagId, action: 'apply' })
    }
  }
  const cases = [
    { count: 6 },
    { accountId, count: 6 },
    { folder: 'Drafts', accountId, count: 2 },
    { collection: 'drafts', accountId, count: 1 },
    { collection: 'outbox', count: 1 },
    { collection: 'sent', count: 2 },
    { collection: 'trash', count: 0 },
    { collection: 'sent', accountId: accountId + 1, count: 0 },
  ]
  const tool = labels as unknown as { handler: (input: Record<string, unknown>) => Promise<unknown> }
  for (const { count, ...input } of cases) {
    const url = new URL('https://postroom.example.test/api/mail/bundles')
    for (const [key, value] of Object.entries(input)) {
      url.searchParams.set(key === 'accountId' ? 'mailAccountId' : key, String(value))
    }
    const api = await bundles(requestEvent(new Request(url)))
    expect(api, url.search).toEqual({ counts: count ? [{ id: tagId, count }] : [] })
    expect(await tool.handler(input), url.search).toMatchObject({ structuredContent: { counts: api.counts } })
  }
})
