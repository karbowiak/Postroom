import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ZodRawShape } from 'zod'
import { setRequestAccountResolver } from '../server/lib/account-context'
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
  it('denies every write tool to read-only clients before accessing resources', async () => {
    setRequestAccountResolver(() => ({ mcpScopes: [...readScopes] }))
    for (const tool of tools.filter(tool => !tool.annotations.readOnlyHint)) {
      const result = await tool.handler({})
      expect(result, tool.name).toMatchObject({
        isError: true,
        _meta: { 'mcp/www_authenticate': expect.any(Array) },
      })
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
