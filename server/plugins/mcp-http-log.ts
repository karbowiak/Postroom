import { defineNitroPlugin } from 'nitropack/runtime'
import { config } from '../lib/config'
import { noteMcpResponseError, startMcpHttpLog } from '../lib/mcp-http-log'

export default defineNitroPlugin(nitro => {
  if (config.POSTROOM_MCP_REQUEST_LOGS === 'false') return
  nitro.hooks.hook('request', startMcpHttpLog)
  nitro.hooks.hook('beforeResponse', (event, response) => noteMcpResponseError(event, response.body))
})
