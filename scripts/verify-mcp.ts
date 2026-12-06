import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { authDb, digest, registerAccount } from '../server/lib/accounts'
import { createGroupwareAccount, deleteGroupwareAccount } from '../server/lib/groupware-accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { defaultMailPreferences } from '../shared/mail'
import { saveGroupwarePreferences } from '../server/lib/groupware-preferences'
import { initializeScriptDatabase, closePostgres } from './lib/database-runtime'

await initializeScriptDatabase()

// Real MCP transport and local disposable tenant data only. Never sends mail,
// modifies a real DAV resource, or queues changes on the user's mail account.
const base = process.env.POSTROOM_TEST_URL || 'http://localhost:3010'
const account = await registerAccount({
  host: '127.0.0.1',
  port: 1,
  user: `mcp-${randomUUID()}@example.test`,
  password: '',
})
const clients: Client[] = []
const service = {
  label: 'Fixture',
  url: 'https://fixture.invalid',
  user: 'fixture',
  password: 'fixture',
  syncMinutes: null,
}
async function connect(scopes: string[]) {
  const token = randomUUID()
  await authDb()
    .prepare('INSERT INTO api_tokens(token_hash,account_id,created_at,scopes) VALUES(?,?,?,?)')
    .run(digest(token), account.id, Date.now(), scopes.join(' '))
  const client = new Client({ name: 'Postroom MCP verification', version: '1' })
  clients.push(client)
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  )
  return client
}
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(!result.isError, `${name} failed: ${JSON.stringify(result)}`)
  return result.structuredContent as Record<string, unknown>
}
const readScopes = ['mail.read', 'calendar.read', 'contacts.read']
try {
  const nextcloud = await withAccount(account.id, () =>
    createGroupwareAccount({ ...service, kind: 'nextcloud' }),
  )
  const ids = await withAccount(account.id, async () => {
    const inbox = Number(
      (await db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','Inbox')").run()).lastInsertRowid,
    )
    await db()
      .prepare('INSERT INTO mailboxes(path,name,special_use) VALUES(?,?,?)')
      .run('Deleted', 'Deleted', '\\Trash')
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
          .prepare('INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?)')
          .run('calendar', 'https://fixture.invalid/cal/', 'Fixture calendar')
      ).lastInsertRowid,
    )
    const book = Number(
      (
        await db()
          .prepare('INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?)')
          .run('contacts', 'https://fixture.invalid/book/', 'Fixture contacts')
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
  const reader = await connect(readScopes)
  const catalog = await reader.listTools()
  assert.ok(
    catalog.tools.length >= 63,
    `Nuxt discovered ${catalog.tools.length}/63 tools; names: ${catalog.tools.map(tool => tool.name).join(', ')}`,
  )
  for (const tool of catalog.tools) {
    assert.ok(tool.description && tool.inputSchema, `${tool.name} has a schema and description`)
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} has a read/write hint`)
  }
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
    assert.ok(
      (await reader.callTool({ name, arguments: args })).isError,
      `${name} denied to read-only credential`,
    )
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
  const metadata = (await fetch(base + '/.well-known/oauth-authorization-server').then(response =>
    response.json(),
  )) as { scopes_supported: string[] }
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
} finally {
  await Promise.allSettled(clients.map(client => client.close()))

  await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  await closePostgres()
}
