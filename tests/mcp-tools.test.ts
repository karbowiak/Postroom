import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ZodRawShape } from 'zod'
import { setRequestAccountResolver } from '../server/lib/account-context'
import { defaultAccount } from '../server/lib/accounts'
import { createDraft } from '../server/lib/mail-draft-create'
import * as outbox from '../server/lib/mail-outbox'
import { scopedResult } from '../server/lib/mcp-tools'
import { normalizeScopes, readScopes, supportedScopes } from '../server/lib/mcp-scopes'
import { mcpViewUri } from '../shared/mcp-views'
vi.mock('@nuxtjs/mcp-toolkit/server', () => ({ defineMcpTool: (definition: unknown) => definition }))
type Tool = {
  name: string
  description: string
  inputSchema: ZodRawShape
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
  }
  _meta: {
    securitySchemes: {
      scopes: string[]
    }[]
    ui?: { resourceUri?: string; visibility?: string[] }
  }
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown
}
const modules = import.meta.glob<{
  default: Tool
}>('../server/mcp/tools/*.ts', { eager: true })
const tools = Object.values(modules).map(module => module.default)
const actionHints = [
  {
    hints: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    names: [
      'contacts_create',
      'mail_draft_attachment_add',
      'mail_draft_create',
      'mail_draft_save',
      'mail_label_create',
      'mail_send_cancel',
    ],
  },
  {
    hints: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    names: ['calendar_create', 'calendar_trash_restore'],
  },
  {
    hints: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    names: [
      'calendar_capabilities',
      'calendar_dav_read',
      'calendar_events',
      'calendar_free_busy',
      'calendar_get',
      'calendar_list',
      'calendar_search',
      'calendar_sync',
      'calendar_trash',
      'contacts_address_books',
      'contacts_capabilities',
      'contacts_dav_read',
      'contacts_duplicates',
      'contacts_field_schema',
      'contacts_get',
      'contacts_group_change',
      'contacts_groups',
      'contacts_merge_preview',
      'contacts_search',
      'contacts_sync',
      'index_status',
      'mail_action_status',
      'mail_attachment_get',
      'mail_draft_sync',
      'mail_drafts',
      'mail_flags_change',
      'mail_folders',
      'mail_get',
      'mail_inspect',
      'mail_label_change',
      'mail_label_retry',
      'mail_label_update',
      'mail_labels_selection',
      'mail_mark_read',
      'mail_search',
      'mail_set_flag',
      'mail_sync',
      'mail_tags',
    ],
  },
  {
    hints: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
    names: ['contacts_merge', 'contacts_object_put', 'mail_folder_manage'],
  },
  {
    hints: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    names: [
      'calendar_dav_write',
      'calendar_object_put',
      'calendar_transfer',
      'contacts_dav_write',
      'contacts_transfer',
    ],
  },
  {
    hints: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
    names: [
      'contacts_delete',
      'contacts_update',
      'mail_draft_delete',
      'mail_label_delete',
      'mail_move',
      'mail_undo',
    ],
  },
  {
    hints: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    names: ['calendar_delete', 'calendar_update', 'mail_send'],
  },
]
afterEach(() => setRequestAccountResolver(undefined))
describe('MCP capability contracts', () => {
  it('discovers unique, documented tools with supported scopes and accurate read/write hints', () => {
    expect(new Set(tools.map(tool => tool.name)).size).toBe(tools.length)
    for (const tool of tools) {
      const scopes = tool._meta.securitySchemes.flatMap(scheme => scheme.scopes)
      expect(scopes.length, tool.name).toBeGreaterThan(0)
      const domain = tool.name === 'index_status' ? 'mail' : tool.name.split('_')[0]
      expect(
        scopes.every(scope => scope.startsWith(domain + '.')),
        tool.name,
      ).toBe(true)
      expect(tool.description.length, tool.name).toBeGreaterThan(30)
      expect(
        scopes.every(scope => supportedScopes.includes(scope as (typeof supportedScopes)[number])),
        tool.name,
      ).toBe(true)
      expect(tool.annotations.readOnlyHint, tool.name).toBe(scopes.every(scope => scope.endsWith('.read')))
      expect(tool.inputSchema, tool.name).toBeDefined()
    }
    for (const name of [
      'calendar_create',
      'calendar_update',
      'calendar_delete',
      'contacts_create',
      'contacts_update',
      'contacts_delete',
      'contacts_merge',
      'contacts_search',
      'calendar_search',
      'mail_attachment_get',
    ]) {
      expect(
        tools.some(tool => tool.name === name),
        name,
      ).toBe(true)
    }
  })
  it('preserves the advertised action hints for every tool', () => {
    const expected = new Map(
      actionHints.flatMap(({ names, hints }) => names.map(name => [name, hints] as const)),
    )
    expect([...expected.keys()].sort()).toEqual(tools.map(tool => tool.name).sort())
    for (const tool of tools) expect(tool.annotations, tool.name).toMatchObject(expected.get(tool.name)!)
  })
  it('links four read tools to views and reserves every write tool for the model', () => {
    expect(
      Object.fromEntries(
        tools.flatMap(tool => {
          const uri = tool._meta.ui?.resourceUri
          return uri ? [[tool.name, uri]] : []
        }),
      ),
    ).toEqual({
      mail_search: mcpViewUri('mail-list'),
      mail_get: mcpViewUri('mail-reader'),
      calendar_events: mcpViewUri('agenda'),
      contacts_search: mcpViewUri('contacts'),
    })
    for (const tool of tools) {
      if (tool.annotations.readOnlyHint) {
        expect(tool._meta.ui?.visibility ?? ['model'], tool.name).toContain('model')
      } else {
        expect(tool._meta.ui, tool.name).toEqual({ visibility: ['model'] })
      }
    }
  })
  describe('missing permissions', () => {
    // Replace domain entry points after the tools have built their input schemas.
    const domains = import.meta.glob<Record<string, unknown>>(
      [
        '../server/lib/{db,accounts,dav,dav-operations,dav-transfer,status,search,nextcloud-dav,groupware-config,groupware-preferences}.ts',
        '../server/lib/{mcp-calendar,mcp-contacts,mcp-dav,mcp-imap,mcp-mail}.ts',
        '../server/lib/{contacts-write,contact-merge,mail,mail-actions,mail-collections,mail-compose,mail-draft-create,mail-draft-sync,mail-outbox,mail-keywords,mail-source,tags,work-retry,outbound-servers}.ts',
      ],
      { eager: true },
    )
    const unexpectedWork = vi.fn(() => {
      throw new Error('A denied MCP call started domain work')
    })
    beforeAll(() => {
      for (const domain of Object.values(domains)) {
        for (const [name, value] of Object.entries(domain)) {
          if (typeof value === 'function') {
            vi.spyOn(domain as Record<string, () => unknown>, name).mockImplementation(unexpectedWork)
          }
        }
      }
      vi.stubGlobal('fetch', unexpectedWork)
    })
    afterAll(() => {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })
    it.each(tools)('denies $name before starting work', async tool => {
      unexpectedWork.mockClear()
      for (const required of tool._meta.securitySchemes.flatMap(scheme => scheme.scopes)) {
        const others = supportedScopes.filter(scope => scope !== required)
        for (const granted of [[], ...others.map(scope => [scope]), others]) {
          setRequestAccountResolver(() => ({ mcpScopes: granted }))
          const requested = [...granted, required].sort().join(' ')
          const result = await tool.handler({})
          expect(result, tool.name).toMatchObject({
            isError: true,
            content: [{ type: 'text', text: expect.stringContaining(`needs ${required}.`) }],
            _meta: {
              'mcp/www_authenticate': [expect.stringMatching(/^Bearer error="insufficient_scope",/)],
            },
          })
          expect(result).toMatchObject({
            _meta: { 'mcp/www_authenticate': [expect.stringContaining(`scope="${requested}"`)] },
          })
          expect(unexpectedWork).not.toHaveBeenCalled()
        }
      }
    })
  })
  it('delegates an authorized call once and returns the structured result', async () => {
    setRequestAccountResolver(() => ({ mcpScopes: ['contacts.read'] }))
    const work = vi.fn(() => ({ id: 1 }))
    expect(await scopedResult('contacts.read', work)).toEqual({
      content: [{ type: 'text', text: '{"id":1}' }],
      structuredContent: { id: 1 },
    })
    expect(work).toHaveBeenCalledTimes(1)
  })
  it('reports an invalid mail search as a client error', async () => {
    setRequestAccountResolver(() => ({ mcpScopes: ['mail.read'] }))
    const search = tools.find(tool => tool.name === 'mail_search')!
    expect(await search.handler({ folder: 'INBOX', collection: 'trash' })).toMatchObject({
      isError: true,
      structuredContent: {
        status: 400,
        error: 'Choose folder or collection, not both.',
        retry: 'Inspect the error and current state before retrying.',
      },
    })
  })
  it('rejects a send when any reviewed field differs from the saved draft', async () => {
    const user = (await defaultAccount())!
    setRequestAccountResolver(() => ({ accountId: user.id, mcpScopes: ['mail.send'] }))
    const draft = await createDraft()
    const send = tools.find(tool => tool.name === 'mail_send')!
    const queue = vi.spyOn(outbox, 'queueSend').mockRejectedValue(new Error('Unexpected queued send'))
    try {
      for (const [field, changed] of Object.entries({
        to: ['to@example.test'],
        cc: ['cc@example.test'],
        bcc: ['bcc@example.test'],
        subject: 'Edited',
        text: 'Edited',
        attachmentIds: [crypto.randomUUID()],
        inReplyTo: '<changed@example.test>',
        references: ['<changed@example.test>'],
      })) {
        expect(await send.handler({ ...draft, [field]: changed }), field).toMatchObject({
          isError: true,
          structuredContent: {
            status: 409,
            error: 'The draft differs from the approved send payload. Read and review it again.',
          },
        })
      }
      expect(queue).not.toHaveBeenCalled()
    } finally {
      queue.mockRestore()
    }
  })
  it('keeps new permissions opt-in and normalizes them without upgrading old grants', () => {
    expect(normalizeScopes(undefined)).toBe([...readScopes].sort().join(' '))
    expect(normalizeScopes('calendar.write contacts.write calendar.write')).toBe(
      'calendar.write contacts.write',
    )
    expect(() => normalizeScopes('nextcloud.admin')).toThrow('Unsupported scope')
  })
})
