import { defineMcpResource } from '@nuxtjs/mcp-toolkit/server'
import { mcpViews, mcpViewUri, type McpView } from '../../shared/mcp-views'

const mimeType = 'text/html;profile=mcp-app'
const csp = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }

function defineViewResource(view: McpView) {
  const uri = mcpViewUri(view)
  return defineMcpResource({
    name: view,
    title: mcpViews[view],
    uri,
    metadata: { mimeType },
    async handler() {
      const text = await useStorage('assets:server:mcp-views').getItem<string>(`${view}.html`)
      if (typeof text !== 'string') throw new Error(`Missing MCP view: ${view}`)
      return { contents: [{ uri, mimeType, text, _meta: { ui: { csp, prefersBorder: true } } }] }
    },
  })
}

export const mcpViewResources = (Object.keys(mcpViews) as McpView[]).map(defineViewResource)
