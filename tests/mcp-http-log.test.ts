import { afterEach, expect, it, vi } from 'vitest'
import {
  noteMcpMethod,
  noteMcpOAuthClient,
  noteMcpResponseError,
  startMcpHttpLog,
} from '../server/lib/mcp-http-log'
import { requestEvent } from './helpers/http'

afterEach(() => vi.restoreAllMocks())

it('logs the OAuth client and known MCP method with a safe transport failure reason', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  const privateValue = 'fixture-secret'
  const url = new URL(`http://localhost/mcp?code=${privateValue}`)
  const body = { method: 'tools/call', params: { arguments: { body: privateValue } } }
  const event = requestEvent(
    new Request(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${privateValue}`, 'content-type': 'application/json' },
    }),
  )
  event.node.req.headers['content-length'] = String(JSON.stringify(body).length)
  Object.assign(event.node.req, { body })
  startMcpHttpLog(event)
  noteMcpOAuthClient(event, 'registered-client')
  await noteMcpMethod(event)
  await noteMcpResponseError(
    event,
    Response.json(
      { error: { message: `Bad Request: Unsupported protocol version: ${privateValue}` } },
      { status: 400 },
    ),
  )
  event.node.res.statusCode = 400
  event.node.res.emit('finish')

  expect(log).toHaveBeenCalledOnce()
  const [tag, line] = log.mock.calls[0]!
  expect(tag).toBe('[mcp-http]')
  expect(line).not.toContain(privateValue)
  expect(JSON.parse(line)).toEqual({
    method: 'POST',
    path: '/mcp',
    status: 400,
    durationMs: expect.any(Number),
    clientId: 'registered-client',
    mcpMethod: 'tools/call',
    reason: 'unsupported_protocol_version',
  })
})

it('omits unrecognized path segments and response text from OAuth error logs', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  const event = requestEvent(new Request('http://localhost/oauth/fixture-secret'))
  startMcpHttpLog(event)
  await noteMcpResponseError(event, { error: 'invalid_grant', error_description: 'fixture-secret' })
  event.node.res.statusCode = 400
  event.node.res.emit('finish')

  expect(log).toHaveBeenCalledOnce()
  const [, line] = log.mock.calls[0]!
  expect(line).not.toContain('fixture-secret')
  expect(JSON.parse(line)).toMatchObject({ method: 'GET', path: '/oauth/*', reason: 'invalid_grant' })
})
