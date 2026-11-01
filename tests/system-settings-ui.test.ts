// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { computed } from 'vue'
import SystemSettings from '../app/components/SystemSettings.vue'
import { accountQueries } from './ui-queries'

const refresh = vi.fn()
let wrapper: VueWrapper | undefined
const info = {
  app: { version: '0.1.0', commit: null },
  runtime: {
    name: 'Bun',
    version: '1.4.4',
    uptime: 3600,
    platform: 'fixture',
    memory: { rss: 0, total: 0 },
    cpus: 1,
  },
  engines: { postgres: '18.6', pgvector: '0.8.7' },
  storage: { database: 1024, data: 512, indexes: 256, vectors: 256, registry: 0, estimated: true },
  counts: {
    messages: 3,
    mailboxes: 1,
    chunks: 10,
    vectors: 5,
    tags: 2,
    tagged: 1,
    waiting: 0,
    calendars: 0,
    addressBooks: 0,
    events: 0,
    contacts: 0,
    aiRequests: 0,
  },
  postgres: {
    version: '18.6',
    driver: 'Bun.SQL',
    poolLimit: 10,
    activity: {
      calls: 42,
      active: 0,
      failed: 1,
      peak: 2,
      meanTimeMs: 1.2,
      maxTimeMs: 4,
      since: '2026-11-01T10:00:00Z',
    },
    extensions: [{ name: 'vector', version: '0.8.7' }],
    migrations: { applied: 2, pending: 0, lastAppliedAt: null },
  },
}
function render(data: typeof info | null = info, error: Error | null = null) {
  vi.stubGlobal('computed', computed)
  refresh.mockImplementation(() =>
    error ? Promise.reject(error) : data ? Promise.resolve(data) : new Promise(() => {}),
  )
  const queries = accountQueries(data ? { 'system-info': data } : {}, refresh)
  wrapper = mount(SystemSettings, {
    props: { status: { account: { id: 'fixture', email: 'fixture@example.test' } } },
    global: {
      plugins: queries.plugins,
      stubs: {
        UIcon: true,
        UButton: { emits: ['click'], template: '<button @click="$emit(\'click\')"><slot/></button>' },
        UAlert: true,
      },
    },
  })
  return wrapper
}
afterEach(() => {
  wrapper?.unmount()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
describe('System settings', () => {
  it('shows concise account storage and activity without manual refresh or global counters', () => {
    const view = render()
    expect(view.text()).toContain('Your account')
    expect(view.text()).toContain('Estimated account usage.')
    expect(view.text()).toContain('Your database activity')
    expect(view.text()).toContain('42')
    expect(view.text()).not.toMatch(/shared|across accounts|write-ahead|Refresh|cache hits|Transactions/i)
    expect(refresh).not.toHaveBeenCalled()
  })
  it('shows loading instead of zero-valued usage, with a retry if loading fails', async () => {
    const loading = render(null)
    expect(loading.text()).toContain('Loading system information')
    expect(loading.find('.system-tiles').exists()).toBe(false)
    loading.unmount()
    const failed = render(null, Error('fixture'))
    await flushPromises()
    expect(failed.get('[role="alert"]').text()).toContain('could not be loaded')
    const requests = refresh.mock.calls.length
    await failed.get('button').trigger('click')
    await flushPromises()
    expect(refresh).toHaveBeenCalledTimes(requests + 1)
  })
})
