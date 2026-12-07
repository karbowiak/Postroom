// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, reactive, ref, Suspense, watch } from 'vue'
import NotificationDevices from '../app/components/NotificationDevices.vue'
import type { NotificationDevice } from '../app/types/api'
import { accountQueries } from './helpers/queries'

afterEach(() => vi.unstubAllGlobals())

const now = Date.now()
const device = (fields: Partial<NotificationDevice>): NotificationDevice => ({
  id: 'a'.repeat(64),
  name: 'Firefox on macOS',
  kind: 'browser',
  route: 'web',
  routeLabel: 'Web Push',
  current: false,
  preview: false,
  alwaysNotify: false,
  createdAt: now - 86_400_000,
  lastUsedAt: null,
  error: null,
  ...fields,
})
const phone = device({
  id: 'b'.repeat(64),
  name: 'Android phone',
  kind: 'android',
  route: 'unifiedpush',
  routeLabel: 'UnifiedPush · ntfy',
  lastUsedAt: now - 3_600_000,
  error: 'Push service returned HTTP 500.',
})

async function render(devices: NotificationDevice[]) {
  for (const [name, value] of Object.entries({ computed, onMounted, reactive, ref, watch })) {
    vi.stubGlobal(name, value)
  }
  vi.stubGlobal('useState', (_key: string, initial: () => unknown) => ref(initial()))
  const remote = vi.fn(async () => ({ ok: true }))
  vi.stubGlobal('$fetch', remote)
  const fixture = accountQueries(
    {},
    vi.fn(async () => devices),
  )
  const wrapper = mount(
    defineComponent({
      setup: () => () => h(Suspense, null, () => h(NotificationDevices, { currentId: null })),
    }),
    {
      global: {
        plugins: fixture.plugins,
        stubs: {
          UButton: { template: '<button type="button" @click="$emit(\'click\')"><slot /></button>' },
          UBadge: { template: '<span class="badge"><slot /></span>' },
          UIcon: true,
        },
      },
    },
  )
  await flushPromises()
  return { wrapper, remote }
}
const button = (wrapper: Awaited<ReturnType<typeof render>>['wrapper'], text: string) =>
  wrapper.findAll('button').find(item => item.text() === text)!

describe('Notification devices', () => {
  it('lists each device with its route, this device, last alert and last error', async () => {
    const { wrapper } = await render([device({ current: true }), phone])
    const rows = wrapper.findAll('.notification-device')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('Firefox on macOS')
    expect(rows[0]!.find('.badge').text()).toBe('This device')
    expect(rows[0]!.text()).toContain('Web Push · no alerts yet')
    expect(rows[0]!.text()).not.toContain('Remove')
    expect(rows[1]!.text()).toContain('UnifiedPush · ntfy · last alert 1 h ago')
    expect(rows[1]!.find('.notification-device-error').text()).toContain(
      'Last delivery failed: Push service returned HTTP 500.',
    )
    wrapper.unmount()
  })

  it('names the next step when no device gets notifications', async () => {
    const { wrapper } = await render([])
    expect(wrapper.find('.notification-devices-empty').text()).toContain(
      'Open Postroom on your phone or desktop and enable them.',
    )
    wrapper.unmount()
  })

  it('removes another device only after confirmation, and sends a test to one device', async () => {
    const { wrapper, remote } = await render([phone])
    await button(wrapper, 'Send test').trigger('click')
    await flushPromises()
    expect(remote).toHaveBeenCalledWith('/api/settings/notifications/test', {
      method: 'POST',
      body: { id: phone.id },
    })
    expect(wrapper.text()).toContain('Test sent. Check that device.')

    await button(wrapper, 'Remove').trigger('click')
    expect(remote).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('Remove this device?')
    await button(wrapper, 'Cancel').trigger('click')
    expect(wrapper.text()).not.toContain('Remove this device?')

    await button(wrapper, 'Remove').trigger('click')
    await button(wrapper, 'Remove').trigger('click')
    await flushPromises()
    expect(remote).toHaveBeenLastCalledWith('/api/settings/notifications', {
      method: 'DELETE',
      body: { id: phone.id },
    })
    wrapper.unmount()
  })
})
