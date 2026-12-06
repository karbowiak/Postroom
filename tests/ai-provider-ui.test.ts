// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { computed, defineComponent, h, reactive, ref, Suspense } from 'vue'
import AIProviderSettings from '../app/components/AIProviderSettings.vue'
import { accountQueries } from './ui-queries'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const usage = {
  day: {},
  month: {},
  models: [],
  recent: [
    {
      id: 1,
      createdAt: Date.parse('2026-10-31T12:18:00Z'),
      purpose: 'embed',
      provider: 'ollama',
      model: 'fixture',
      items: 1,
      inputTokens: 10,
      outputTokens: 0,
      durationMs: 100,
      cost: 0,
      ok: 1,
      error: null,
    },
  ],
}

async function mountSettings(configured: boolean) {
  for (const [name, value] of Object.entries({ computed, reactive, ref })) vi.stubGlobal(name, value)
  const toast = { add: vi.fn() }
  vi.stubGlobal('useToast', () => toast)
  const refresh = vi.fn(async () => {})
  const queries = accountQueries({ 'ai-usage': usage })
  vi.stubGlobal('useFetch', async () => ({
    data: ref({
      configured,
      baseUrl: 'https://api.example.test/v1',
      host: 'api.example.test',
      hasKey: configured,
      keyHint: '',
      origins: [],
    }),
    refresh,
  }))
  const wrapper = mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(AIProviderSettings) }) }),
    {
      global: {
        plugins: queries.plugins,
        stubs: {
          UBadge: { template: '<span><slot /></span>' },
          UButton: { template: '<button @click="$emit(\'click\')"><slot /></button>' },
          UFormField: { template: '<label><slot /></label>' },
          USelect: true,
          UInput: true,
          UAlert: { props: ['description'], template: '<div role="alert">{{ description }}</div>' },
        },
      },
    },
  )
  await flushPromises()
  return { wrapper, toast, refresh }
}

it('formats request dates consistently without runtime-specific locale punctuation', async () => {
  const native = vi.spyOn(Date.prototype, 'toLocaleString').mockReturnValue('Runtime-specific date')
  const { wrapper } = await mountSettings(false)
  expect(wrapper.get('.ai-table .nowrap').text()).toBe('31 Oct, 13:18')
  expect(native).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('shows an error when disconnecting the provider fails', async () => {
  const request = vi.fn(async () => {
    throw { data: { message: 'The provider could not be removed.' } }
  })
  vi.stubGlobal('$fetch', request)
  const { wrapper, toast, refresh } = await mountSettings(true)
  const disconnect = wrapper.findAll('button').find(button => button.text() === 'Disconnect')!
  await disconnect.trigger('click')
  await flushPromises()
  expect(request).toHaveBeenCalledWith('/api/settings/ai/connection', { method: 'DELETE' })
  expect(wrapper.get('[role=alert]').text()).toBe('The provider could not be removed.')
  expect(toast.add).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
  wrapper.unmount()
})
