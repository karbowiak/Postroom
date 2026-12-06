// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { computed, ref } from 'vue'
import SystemSettings from '../app/components/SystemSettings.vue'
import { accountQueries } from './helpers/queries'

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
const usage = {
  database: 6 * 1024 ** 3,
  totals: { users: 2, messages: 75_240, accounts: 3 },
  users: [
    {
      id: 'fixture',
      email: 'fixture@example.test',
      name: 'Ada',
      role: 'admin',
      disabled: false,
      messages: 75_234,
      mailAccounts: 1,
      groupwareAccounts: 1,
      items: 126,
      storage: 2048,
    },
  ],
}
function render(
  data: typeof info | null = info,
  error: Error | null = null,
  scope: 'user' | 'admin' = 'user',
) {
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('ref', ref)
  refresh.mockImplementation(() =>
    error ? Promise.reject(error) : data ? Promise.resolve(data) : new Promise(() => {}),
  )
  const queries = accountQueries(data ? { 'system-info': data, 'admin-system': usage } : {}, refresh)
  wrapper = mount(SystemSettings, {
    props: { status: { account: { id: 'fixture', email: 'fixture@example.test' } }, scope },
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
  it('shows a user their own storage and index, without server internals or manual refresh', () => {
    const view = render()
    expect(view.text()).toContain('Your account')
    expect(view.text()).toContain('Estimated account usage.')
    expect(view.text()).not.toMatch(/Connection pool|database activity|Usage by user|Uptime|Refresh/i)
    expect(refresh).not.toHaveBeenCalled()
  })
  it('shows administrators the whole server and each user’s share', () => {
    const view = render(info, null, 'admin')
    expect(view.text()).toContain('Usage by user')
    expect(view.text()).toContain('75,234')
    expect(view.text()).toContain('6.0 GB')
    expect(view.text()).toContain('Your database activity')
    expect(view.text()).toContain('42')
    expect(view.text()).not.toContain('Estimated account usage.')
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
