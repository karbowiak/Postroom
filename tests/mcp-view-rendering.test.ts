// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mountView } from '../mcp-views/mount'
import { render as agenda } from '../mcp-views/agenda'
import { render as contacts } from '../mcp-views/contacts'
import { render as mail } from '../mcp-views/mail-list'
import { render as reader } from '../mcp-views/mail-reader'

const unsafe = '<img src=x onerror=alert(1)> <script>alert(1)</script> javascript:alert(1)'
const origin = 'https://test-host.example'
const fixtures = [
  ['Mail results', mail, { messages: [{ subject: unsafe, flags: [] }] }],
  ['Message', reader, { id: 1, subject: 'Test message', text: unsafe }],
  ['Agenda', agenda, { events: [{ summary: unsafe, start: '2026-01-01', end: '2026-01-02', allDay: true }] }],
  ['Contacts', contacts, { contacts: [{ name: unsafe, emails: [unsafe] }] }],
] as const

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
  delete document.documentElement.dataset.theme
})

it.each(fixtures)('renders %s with text nodes and follows the host theme', (name, render, data) => {
  const postMessage = vi.fn()
  const host = { postMessage }
  vi.stubGlobal('parent', host)
  const from = (payload: Record<string, unknown>, sender = host, sourceOrigin = origin) => {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: sourceOrigin,
        source: sender as unknown as Window,
        data: { jsonrpc: '2.0', ...payload },
      }),
    )
  }
  const root = document.createElement('main')
  document.body.append(root)
  mountView(name, render, root)
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'ui/initialize',
      params: expect.objectContaining({
        protocolVersion: '2026-01-26',
      }),
    }),
    '*',
  )
  from({
    id: 'postroom-initialize',
    result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } },
  })
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ method: 'ui/notifications/initialized' }),
    origin,
  )
  expect(document.documentElement.dataset.theme).toBe('dark')
  const result = { method: 'ui/notifications/tool-result', params: { structuredContent: data } }
  from(result, { postMessage: vi.fn() })
  from(result, host, 'https://other.example')
  expect(root.textContent).not.toContain(unsafe)
  from(result)
  expect(root.textContent).toContain(unsafe)
  expect(root.querySelector('img, script, a, iframe')).toBeNull()
  from({ method: 'ui/notifications/host-context-changed', params: { theme: 'light' } })
  expect(document.documentElement.dataset.theme).toBe('light')
  expect(postMessage.mock.calls.map(([message]) => message.method)).not.toContain('tools/call')
  from({ method: 'ui/resource-teardown', id: 9 })
  expect(postMessage).toHaveBeenCalledWith({ jsonrpc: '2.0', id: 9, result: {} }, origin)
})
