import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ZodRawShape } from 'zod'
import { setRequestAccountResolver } from '../server/lib/account-context'
import { scopedResult } from '../server/lib/mcp-tools'
import { normalizeScopes, readScopes, supportedScopes } from '../server/lib/mcp-scopes'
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
  }
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown
}
const modules = import.meta.glob<{
  default: Tool
}>('../server/mcp/tools/*.ts', { eager: true })
const tools = Object.values(modules).map(module => module.default)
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
  describe('missing permissions', () => {
    // Replace domain entry points after the tools have built their input schemas.
    const domains = import.meta.glob<Record<string, unknown>>(
      [
        '../server/lib/{db,accounts,dav,status,search,nextcloud-dav,groupware-config,groupware-preferences}.ts',
        '../server/lib/{mcp-calendar,mcp-contacts,mcp-dav,mcp-imap,mcp-mail}.ts',
        '../server/lib/{contacts-write,contact-merge,mail,mail-actions,mail-collections,mail-compose,mail-keywords,mail-source,tags,outbound-servers}.ts',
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
  it('keeps new permissions opt-in and normalizes them without upgrading old grants', () => {
    expect(normalizeScopes(undefined)).toBe([...readScopes].sort().join(' '))
    expect(normalizeScopes('calendar.write contacts.write calendar.write')).toBe(
      'calendar.write contacts.write',
    )
    expect(() => normalizeScopes('nextcloud.admin')).toThrow('Unsupported scope')
  })
})
