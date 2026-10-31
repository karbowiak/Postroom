// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, reactive, ref, Suspense } from 'vue'
import { createMemoryHistory, createRouter, useRoute, useRouter } from 'vue-router'
import {
  SelectContent,
  SelectItem,
  SelectItemText,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from 'reka-ui'
import SettingsView from '../app/components/SettingsView.vue'
import MailSettings from '../app/components/MailSettings.vue'
import ConnectionSettings from '../app/components/ConnectionSettings.vue'
import { defaultMailPreferences, type MailPreferences } from '../shared/mail'

// Keep the real select primitives: a native-select stub hides invalid item values.
const Select = defineComponent({
  props: ['modelValue', 'items'],
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () =>
      h(
        SelectRoot,
        {
          modelValue: props.modelValue,
          'onUpdate:modelValue': value => emit('update:modelValue', value),
        },
        {
          default: () => [
            h(SelectTrigger, attrs, { default: () => h(SelectValue) }),
            h(SelectContent, null, {
              default: () =>
                h(SelectViewport, null, {
                  default: () =>
                    props.items.map((item: { label: string; value: string | number }) =>
                      h(
                        SelectItem,
                        { value: item.value },
                        {
                          default: () => h(SelectItemText, null, { default: () => item.label }),
                        },
                      ),
                    ),
                }),
            }),
          ],
        },
      )
  },
})
const Field = defineComponent({
  props: ['label'],
  setup(props, { slots }) {
    return () => h('div', { 'data-field': props.label }, slots.default?.())
  },
})
let wrapper: VueWrapper | undefined
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

async function settings(folders: Partial<MailPreferences['folders']> = {}) {
  const errors: unknown[] = []
  const preferences = {
    ...defaultMailPreferences,
    folders: { ...defaultMailPreferences.folders, ...folders },
  }
  const request = vi.fn(async (_url: string, options: { body: MailPreferences }) =>
    JSON.parse(JSON.stringify(options.body)),
  )
  vi.stubGlobal('$fetch', request)
  vi.stubGlobal('useFetch', async (url: string) => ({
    data: ref(
      url === '/api/settings/mail'
        ? preferences
        : url === '/api/status'
          ? { mail: { mailboxes: [{ path: 'Archive', selectable: true }] } }
          : { mail: { user: 'reader@example.test' }, nextcloud: { url: '', user: '' } },
    ),
    error: ref(null),
  }))
  for (const [key, value] of Object.entries({ ref, reactive, computed, useRoute, useRouter })) {
    vi.stubGlobal(key, value)
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/settings', component: SettingsView }],
  })
  await router.push('/settings?section=appearance')
  await router.isReady()
  wrapper = mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(SettingsView) }) }),
    {
      attachTo: document.body,
      global: {
        plugins: [router],
        components: { MailSettings, ConnectionSettings },
        stubs: {
          AppearanceSettings: true,
          NotificationSettings: true,
          MailPrivacySettings: true,
          AISettings: true,
          EmbeddingSettings: true,
          TagSettings: true,
          USelect: Select,
          UFormField: Field,
          UIcon: true,
          UButton: { template: '<button><slot /></button>' },
          UInput: true,
          UTextarea: true,
          USwitch: true,
          UAlert: true,
          UBadge: true,
        },
        config: { errorHandler: error => errors.push(error) },
      },
    },
  )
  await flushPromises()
  async function section(label: string) {
    const button = wrapper!.findAll('.side-nav-item').find(button => button.text() === label)!
    await button.trigger('click')
    await flushPromises()
  }
  return { errors, request, section }
}

describe('Mail settings', () => {
  it('opens Mail and then Connections repeatedly without render errors', async () => {
    const app = await settings()
    for (let i = 0; i < 3; i++) {
      await app.section('Mail')
      expect(wrapper!.text()).toContain('Reading')
      await app.section('Connections')
      expect(wrapper!.text()).toContain('Connected accounts')
    }
    expect(app.errors).toEqual([])
  })

  it('saves detected folders as empty paths and allows choosing and clearing an override', async () => {
    const app = await settings({ archive: 'Archive' })
    await app.section('Mail')
    const archive = wrapper!.get('[data-field="Archive"]').getComponent(SelectRoot)
    expect(archive.props('modelValue')).toBe('Archive')
    archive.vm.$emit('update:modelValue', 0)
    await flushPromises()
    await wrapper!.get('form.settings-stack').trigger('submit')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail', {
      method: 'PUT',
      body: { ...defaultMailPreferences, folders: { ...defaultMailPreferences.folders } },
    })
    archive.vm.$emit('update:modelValue', 'Archive')
    await flushPromises()
    await wrapper!.get('form.settings-stack').trigger('submit')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail', {
      method: 'PUT',
      body: { ...defaultMailPreferences, folders: { ...defaultMailPreferences.folders, archive: 'Archive' } },
    })
    expect(app.errors).toEqual([])
  })
})
