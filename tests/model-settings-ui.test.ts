// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount, enableAutoUnmount } from '@vue/test-utils'
import { computed, defineComponent, h, ref, Suspense, watch, type Component } from 'vue'
import AISettings from '../app/components/AISettings.vue'
import EmbeddingSettings from '../app/components/EmbeddingSettings.vue'
import MailPrivacySettings from '../app/components/MailPrivacySettings.vue'
import { accountQueries } from './helpers/queries'

enableAutoUnmount(afterEach)
afterEach(() => vi.unstubAllGlobals())

const baseUrl = 'http://fixture.test:11434'
const settings = { provider: 'ollama', enabled: true, baseUrl, model: 'fixture' }
const ai = {
  settings: { ...settings, maxCharacters: 6000, engine: 'decision' },
  queue: { done: 4 },
  recent: [],
}
const embeddings = { settings: { ...settings, dimensions: 512, queryPrefix: '', passagePrefix: '' } }
const panels = [
  { path: '/api/settings/ai', component: AISettings, data: ai },
  { path: '/api/settings/embeddings', component: EmbeddingSettings, data: embeddings },
]

async function render(component: Component, path: string, initial: object) {
  const request = vi.fn(async (url: string) => (url === path ? initial : { senders: [], tags: [] }))
  const { plugins } = accountQueries({}, request)
  const write = vi.fn()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    $fetch: write,
    useToast: () => ({ add: vi.fn() }),
  })) {
    vi.stubGlobal(name, value)
  }
  const wrapper = mount(defineComponent({ setup: () => () => h(Suspense, null, () => h(component)) }), {
    global: {
      plugins,
      stubs: {
        UAlert: { props: ['description'], template: '<p role="alert">{{description}}</p>' },
        UButton: { props: ['loading'], template: '<button :aria-busy="!!loading"><slot/></button>' },
        UInput: {
          props: ['modelValue'],
          template:
            '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.type === \'number\' ? $event.target.valueAsNumber : $event.target.value)" />',
        },
        UCheckbox: {
          props: ['label', 'modelValue'],
          template:
            '<label><input type="checkbox" :checked="modelValue" @change="$emit(\'update:modelValue\', $event.target.checked)" />{{label}}</label>',
        },
        UFormField: { props: ['label'], template: '<label>{{label}}<slot/></label>' },
        UTextarea: true,
        UBadge: true,
        USwitch: true,
        USelect: true,
        UIcon: true,
        AIModelPicker: true,
      },
    },
  })
  await flushPromises()
  return { wrapper, write, request }
}

it.each(panels)(
  'loads, edits and retries settings at $path, then waits for refresh',
  async ({ component, path, data }) => {
    const { wrapper, write, request } = await render(component, path, data)
    const url = wrapper.get<HTMLInputElement>('input[type=url]')
    expect(url.element.value).toBe(baseUrl)
    const edited = { ...data.settings, baseUrl: 'http://changed.test:11434' }
    await url.setValue(edited.baseUrl)
    write.mockRejectedValueOnce({ data: { message: 'Fixture failure' } })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toBe('Fixture failure')
    expect(url.element.value).toBe(edited.baseUrl)
    const refresh = Promise.withResolvers<object>()
    request.mockReturnValueOnce(refresh.promise)
    write.mockResolvedValueOnce({ settings: edited })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(write).toHaveBeenLastCalledWith(path, {
      method: 'PUT',
      body: component === AISettings ? edited : { settings: edited, rebuild: false },
    })
    const save = wrapper.get('button[type=submit]')
    expect(save.attributes('aria-busy')).toBe('true')
    expect(request).toHaveBeenLastCalledWith(path)
    refresh.resolve({ ...data, settings: edited })
    await flushPromises()
    expect(save.attributes('aria-busy')).toBe('false')
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
  },
)

it('requires confirmation to rebuild the vector index', async () => {
  const path = '/api/settings/embeddings'
  const { wrapper, write } = await render(EmbeddingSettings, path, embeddings)
  await wrapper.get('input[type=number]').setValue(2048)
  const save = wrapper.get<HTMLButtonElement>('button[type=submit]')
  expect(save.text()).toContain('Delete embeddings & rebuild')
  expect(save.element.disabled).toBe(true)
  expect(wrapper.get('[role=alert]').text()).toContain('Saving deletes every embedding')
  expect(write).not.toHaveBeenCalled()
  await wrapper.get('input[type=checkbox]').setValue(true)
  expect(save.element.disabled).toBe(false)
  const edited = { ...embeddings.settings, dimensions: 2048 }
  write.mockResolvedValue({ settings: edited, rebuilt: true, queued: 0 })
  await wrapper.get('form').trigger('submit')
  expect(write).toHaveBeenCalledExactlyOnceWith(path, {
    method: 'PUT',
    body: { settings: edited, rebuild: true },
  })
})

it('keeps the sender after a failed removal and refreshes the list on retry', async () => {
  const path = '/api/settings/mail-rendering'
  const address = 'sender@example.test'
  const { wrapper, write, request } = await render(MailPrivacySettings, path, { senders: [{ address }] })
  const item = wrapper.get('li')
  expect(item.text()).toContain(address)
  write.mockRejectedValueOnce(new Error())
  await item.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toBe('Could not remove this sender. Try again.')
  expect(wrapper.get('li').text()).toContain(address)
  request.mockResolvedValueOnce({ senders: [] })
  await item.get('button').trigger('click')
  await flushPromises()
  expect(write).toHaveBeenLastCalledWith(path, { method: 'DELETE', body: { address } })
  expect(wrapper.find('li').exists()).toBe(false)
  expect(wrapper.text()).toContain('No senders are always allowed.')
})

it('saves how tags are applied as it changes, keeping the saved model and an unsaved model edit apart', async () => {
  const path = '/api/settings/ai'
  const { wrapper, write } = await render(AISettings, path, ai)
  await wrapper.get('input[type=url]').setValue('http://draft.test:11434')
  write.mockImplementation(async (_url: string, { body }: { body: object }) => ({ settings: body }))
  const enabled = wrapper.findAllComponents({ name: 'USwitch' })[0]!
  enabled.vm.$emit('update:modelValue', false)
  await flushPromises()
  expect(write).toHaveBeenCalledExactlyOnceWith(path, {
    method: 'PUT',
    body: { ...ai.settings, enabled: false },
  })
  expect(wrapper.get<HTMLInputElement>('input[type=url]').element.value).toBe('http://draft.test:11434')
  expect(wrapper.text()).toContain('Unsaved changes')
})
