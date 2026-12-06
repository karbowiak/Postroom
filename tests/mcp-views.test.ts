import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer, type ReadResourceCallback } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, expect, it, vi } from 'vitest'
import { buildMcpViews } from '../scripts/build-mcp-views'
import { mcpViewResources } from '../server/lib/mcp-view-resources'
import { mcpViewUri } from '../shared/mcp-views'

vi.mock('@nuxtjs/mcp-toolkit/server', () => ({ defineMcpResource: (definition: unknown) => definition }))

afterEach(() => vi.unstubAllGlobals())

it('lists and serves each built view through MCP with no external origins', async () => {
  const views = await buildMcpViews()
  const files = new Map(views.map(([name, html]) => [`${name}.html`, html]))
  vi.stubGlobal('useStorage', (mount: string) => {
    expect(mount).toBe('assets:server:mcp-views')
    return { getItem: (path: string) => files.get(path) }
  })
  const [toServer, toClient] = InMemoryTransport.createLinkedPair()
  const server = new McpServer({ name: 'Postroom', version: 'test' })
  const client = new Client({ name: 'View tests', version: 'test' })
  for (const resource of mcpViewResources) {
    if (typeof resource.uri !== 'string') throw new Error('Expected a static MCP view URI')
    server.registerResource(
      resource.name!,
      resource.uri,
      resource.metadata ?? {},
      resource.handler as ReadResourceCallback,
    )
  }
  await server.connect(toClient)
  await client.connect(toServer)
  try {
    const listed = await client.listResources()
    expect(listed.resources.map(item => item.uri).sort()).toEqual(
      views.map(([view]) => mcpViewUri(view)).sort(),
    )
    for (const item of listed.resources) {
      expect(item.mimeType).toBe('text/html;profile=mcp-app')
      const { contents } = await client.readResource({ uri: item.uri })
      expect(contents).toEqual([
        expect.objectContaining({
          uri: item.uri,
          mimeType: item.mimeType,
          _meta: {
            ui: {
              csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
              prefersBorder: true,
            },
          },
        }),
      ])
      const content = contents[0]
      if (!content || !('text' in content)) throw new Error('Expected a text resource')
      const html = content.text
      expect(html).toMatch(/<script[^>]*>.+ui\/initialize/s)
      expect(html).toContain('<style')
      expect(html).not.toMatch(/https?:\/\/|<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)\s*=/i)
    }
  } finally {
    await client.close()
    await server.close()
  }
})
