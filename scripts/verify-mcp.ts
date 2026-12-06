import { testMailAccountId } from '../tests/helpers/accounts'
import assert from 'node:assert/strict'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { createGroupwareAccount, deleteGroupwareAccount } from '../server/lib/groupware-accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { defaultMailPreferences } from '../shared/mail'
import { saveGroupwarePreferences } from '../server/lib/groupware-preferences'
import { verificationBaseUrl, withVerificationContext } from './lib/verification-context'
import { mcpViewUri, mcpViews, type McpView } from '../shared/mcp-views'

// Real MCP transport and local disposable tenant data only. Never sends mail,
// modifies a real DAV resource, or queues changes on the user's mail account.
const service = {
  label: 'Fixture',
  url: 'https://fixture.invalid',
  user: 'fixture',
  password: 'fixture',
  syncMinutes: null,
}
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(!result.isError, `${name} failed: ${JSON.stringify(result)}`)
  return result.structuredContent as Record<string, unknown>
}
const readScopes = ['mail.read', 'calendar.read', 'contacts.read']
const chatGptOrigin = 'https://chatgpt.com'
await withVerificationContext(verificationBaseUrl(), async context => {
  const account = await context.createAccount('mcp', { password: 'fixture' })
  const connect = async (scopes: string[]) => await context.connectMcp(account, scopes)
  await verifyMcpAuthentication(context.base)
  const nextcloud = await withAccount(account.id, () =>
    createGroupwareAccount({ ...service, kind: 'nextcloud' }),
  )
  const ids = await withAccount(account.id, async () => {
    const inbox = Number(
      (
        await db()
          .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
          .run(await testMailAccountId())
      ).lastInsertRowid,
    )
    await db()
      .prepare('INSERT INTO mailboxes(mail_account_id,path,name,special_use) VALUES(?,?,?,?)')
      .run(await testMailAccountId(), 'Deleted', 'Deleted', '\\Trash')
    const message = Number(
      (
        await db()
          .prepare(
            'INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at) VALUES(?,1,?,?,?,?)',
          )
          .run(inbox, 'MCP fixture', new Date().toISOString(), hash('mcp-fixture'), new Date().toISOString())
      ).lastInsertRowid,
    )
    const calendar = Number(
      (
        await db()
          .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
          .run(nextcloud.id, 'calendar', 'https://fixture.invalid/cal/', 'Fixture calendar')
      ).lastInsertRowid,
    )
    const book = Number(
      (
        await db()
          .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
          .run(nextcloud.id, 'contacts', 'https://fixture.invalid/book/', 'Fixture contacts')
      ).lastInsertRowid,
    )
    const add = async (collection: number, suffix: string, data: string) =>
      Number(
        (
          await db()
            .prepare(
              'INSERT INTO dav_objects(collection_id,url,etag,data,search_text,synced_at) VALUES(?,?,?,?,?,?)',
            )
            .run(
              collection,
              `https://fixture.invalid/${suffix}`,
              '"one"',
              data,
              data.toLowerCase(),
              new Date().toISOString(),
            )
        ).lastInsertRowid,
      )
    const event = await add(
      calendar,
      'event.ics',
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:fixture-event\r\nDTSTART:20261101T100000Z\r\nDTEND:20261101T110000Z\r\nSUMMARY:MCP planning\r\nEND:VEVENT\r\nEND:VCALENDAR',
    )
    const contact = await add(
      book,
      'one.vcf',
      'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:one\r\nFN:Fixture Person\r\nN:Person;Fixture;;;\r\nEMAIL:fixture@example.test\r\nCATEGORIES:Testers\r\nX-HOBBY:Clockwork\r\nEND:VCARD',
    )
    const source = await add(
      book,
      'two.vcf',
      'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:two\r\nFN:Fixture Person\r\nN:Person;Fixture;;;\r\nEMAIL:fixture@example.test\r\nTEL:+45 12345678\r\nEND:VCARD',
    )
    await db()
      .prepare(
        'INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(account_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
      )
      .run('mail.preferences', JSON.stringify({ ...defaultMailPreferences, mirrorLabels: false }), Date.now())
    await saveGroupwarePreferences({
      defaultCalendarId: calendar,
      defaultAddressBookId: book,
      syncIntervalMinutes: 15,
    })
    return { message, event, contact, source, calendar, book }
  })
  // Exercise the configured toolkit route with ChatGPT's web origin.
  const reader = await context.connectMcp(account, readScopes, { origin: chatGptOrigin })
  const catalog = await reader.listTools()
  const rootReader = await context.connectMcp(account, readScopes, { origin: chatGptOrigin, path: '/' })
  assert.deepEqual(await rootReader.listTools(), catalog)
  assert.ok(
    catalog.tools.length >= 63,
    `Nuxt discovered ${catalog.tools.length}/63 tools; names: ${catalog.tools.map(tool => tool.name).join(', ')}`,
  )
  for (const tool of catalog.tools) {
    assert.ok(tool.description && tool.inputSchema, `${tool.name} has a schema and description`)
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} has a read/write hint`)
    if (!tool.annotations?.readOnlyHint) {
      assert.deepEqual(tool._meta?.ui, { visibility: ['model'] }, tool.name)
    }
  }
  await verifyViews(reader, catalog.tools)
  assert.equal((await call(reader, 'calendar_search', { query: 'planning' })).total, 1)
  assert.equal((await call(reader, 'calendar_list')).defaultCalendarId, ids.calendar)
  assert.equal((await call(reader, 'contacts_address_books')).defaultCollectionId, ids.book)
  assert.equal((await call(reader, 'calendar_get', { id: ids.event })).etag, '"one"')
  assert.equal((await call(reader, 'contacts_search', { query: 'Clockwork', group: 'Testers' })).total, 1)
  const duplicate = await call(reader, 'contacts_duplicates')
  assert.equal(duplicate.total, 1)
  const merge = await call(reader, 'contacts_merge_preview', {
    targetId: ids.contact,
    sourceIds: [ids.source],
  })
  assert.ok(typeof merge.planHash === 'string')
  for (const [name, args] of [
    ['calendar_delete', { id: ids.event, etag: '"one"' }],
    ['contacts_delete', { id: ids.contact, etag: '"one"' }],
    ['contacts_merge', { targetId: ids.contact, sourceIds: [ids.source], planHash: merge.planHash }],
  ] as const) {
    const denied = await reader.callTool({ name, arguments: args })
    assert.ok(denied.isError, `${name} denied to read-only credential`)
    assert.match(String(denied._meta?.['mcp/www_authenticate']), /^Bearer error="insufficient_scope"/)
  }
  const calendarWriter = await connect([...readScopes, 'calendar.write'])
  assert.ok(
    (
      await calendarWriter.callTool({
        name: 'contacts_delete',
        arguments: { id: ids.contact, etag: '"one"' },
      })
    ).isError,
    'calendar writes cannot authorize contact deletion',
  )
  const conflict = await calendarWriter.callTool({
    name: 'calendar_update',
    arguments: { id: ids.event, etag: '"stale"', patch: { summary: 'Cannot apply' } },
  })
  assert.ok(conflict.isError)
  assert.equal((conflict.structuredContent as { status: number }).status, 409)
  const writer = await connect([...readScopes, 'mail.write', 'contacts.write'])
  const label = await call(writer, 'mail_label_create', { name: 'MCP fixture label', color: 'violet' })
  await call(writer, 'mail_label_update', {
    id: label.id,
    name: 'MCP reviewed label',
    color: 'sky',
    bundle: true,
  })
  await call(writer, 'mail_label_change', { messageIds: [ids.message], tagId: label.id, action: 'apply' })
  const selected = await call(reader, 'mail_labels_selection', { folder: 'INBOX', messageIds: [ids.message] })
  assert.ok(JSON.stringify(selected).includes('MCP reviewed label'))
  assert.equal((await call(reader, 'mail_search', { collection: 'trash', tagId: label.id })).total, 0)
  const draft = await call(writer, 'mail_draft_create', { mode: 'new' })
  const uploaded = await call(writer, 'mail_draft_attachment_add', {
    draftId: draft.id,
    filename: 'fixture.txt',
    contentType: 'text/plain',
    data: Buffer.from('fixture').toString('base64'),
  })
  const attachment = uploaded.attachment as { id: string }
  const saved = await call(writer, 'mail_draft_save', {
    id: draft.id,
    revision: draft.revision,
    to: ['nobody@example.test'],
    subject: 'Synthetic draft — never sent',
    text: 'MCP verification only.',
    attachmentIds: [attachment.id],
  })
  assert.equal((await call(reader, 'mail_drafts', { id: draft.id })).revision, saved.revision)
  await call(writer, 'mail_draft_delete', { id: draft.id, revision: saved.revision })
  await call(writer, 'mail_label_change', { messageIds: [ids.message], tagId: label.id, action: 'remove' })
  await call(writer, 'mail_label_delete', { id: label.id })
  const metadata = (await context
    .request('/.well-known/oauth-authorization-server')
    .then(response => response.json())) as { scopes_supported: string[] }
  assert.ok(
    metadata.scopes_supported.includes('calendar.write') &&
      metadata.scopes_supported.includes('contacts.write'),
  )
  await withAccount(account.id, async () => {
    await deleteGroupwareAccount(nextcloud.id)
    await createGroupwareAccount({ ...service, kind: 'caldav' })
  })
  const generic = await connect(readScopes)
  const genericCatalog = await generic.listTools()
  assert.ok(
    !genericCatalog.tools.some(
      tool => tool.name === 'calendar_trash' || tool.name === 'calendar_trash_restore',
    ),
  )
  const unavailable = await reader.callTool({ name: 'calendar_trash', arguments: {} })
  assert.ok(
    unavailable.isError,
    'An existing Nextcloud MCP session cannot access vendor features after switching to generic',
  )
  console.log(
    JSON.stringify({
      tools: catalog.tools.length,
      genericTools: genericCatalog.tools.length,
      reads: 'mail/calendar/contacts verified',
      permissions: 'write domains isolated; read-only writes denied',
      concurrency: 'stale ETags rejected',
      workflows: 'merge preview, groups, labels, attachments and drafts verified',
      liveDataWrites: 'none',
    }),
  )
})

async function verifyMcpAuthentication(base: string) {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'Postroom verification', version: '1' },
    },
  })
  for (const path of ['/', '/mcp']) {
    for (const authorization of [undefined, 'Bearer invalid']) {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          Origin: chatGptOrigin,
          ...(authorization && { Authorization: authorization }),
        },
        body,
        redirect: 'manual',
      })
      assert.equal(response.status, 401, path)
      const challenge = response.headers.get('www-authenticate') || ''
      assert.match(challenge, /^Bearer .*resource_metadata=/)
      assert.equal(challenge.includes('error="invalid_token"'), Boolean(authorization))
      assert.equal(response.headers.get('access-control-allow-origin'), chatGptOrigin)
    }
  }
  const browser = { headers: { Accept: 'text/html' }, redirect: 'manual' } as const
  const homepage = await fetch(base + '/', browser)
  const form = await fetch(base + '/', {
    ...browser,
    method: 'POST',
    body: new URLSearchParams({ fixture: 'browser form' }),
  })
  for (const response of [homepage, form]) {
    assert.equal(response.status, 302)
    assert.equal(response.headers.get('location'), '/login?next=/')
    assert.match(response.headers.get('content-type') || '', /^text\/html/)
  }
}

async function verifyViews(reader: Client, tools: Awaited<ReturnType<Client['listTools']>>['tools']) {
  const views: Record<string, McpView> = {
    mail_search: 'mail-list',
    mail_get: 'mail-reader',
    calendar_events: 'agenda',
    contacts_search: 'contacts',
  }
  const { resources } = await reader.listResources()
  for (const [tool, view] of Object.entries(views)) {
    const uri = mcpViewUri(view)
    assert.deepEqual(tools.find(item => item.name === tool)?._meta?.ui, { resourceUri: uri })
    assert.equal(resources.find(item => item.uri === uri)?.mimeType, 'text/html;profile=mcp-app')
    const { contents } = await reader.readResource({ uri })
    const content = contents[0]
    assert.ok(content && 'text' in content && typeof content.text === 'string', uri)
    assert.equal(content.mimeType, 'text/html;profile=mcp-app')
    assert.deepEqual(content._meta?.ui, {
      csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
      prefersBorder: true,
    })
    assert.ok(content.text.includes(mcpViews[view]))
    assert.doesNotMatch(content.text, /https?:\/\//i)
  }
}
