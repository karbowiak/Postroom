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
it('formats request dates consistently without runtime-specific locale punctuation', async () => {
  const native = vi.spyOn(Date.prototype, 'toLocaleString').mockReturnValue('Runtime-specific date')
  for (const [name, value] of Object.entries({ computed, reactive, ref })) vi.stubGlobal(name, value)
  vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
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
  const queries = accountQueries({ 'ai-usage': usage })
  vi.stubGlobal('useFetch', async (url: string) => ({
    data: ref(
      url.endsWith('/usage')
        ? {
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
        : {
            configured: false,
            baseUrl: 'https://api.example.test/v1',
            host: 'api.example.test',
            hasKey: false,
            keyHint: '',
            origins: [],
          },
    ),
    refresh: vi.fn(),
  }))
  const wrapper = mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(AIProviderSettings) }) }),
    {
      global: {
        plugins: queries.plugins,
        stubs: {
          UBadge: { template: '<span><slot /></span>' },
          UButton: { template: '<button><slot /></button>' },
          UFormField: { template: '<label><slot /></label>' },
          USelect: true,
          UInput: true,
          UAlert: true,
        },
      },
    },
  )
  await flushPromises()
  expect(wrapper.get('.ai-table .nowrap').text()).toBe('31 Oct, 13:18')
  expect(native).not.toHaveBeenCalled()
  wrapper.unmount()
})
