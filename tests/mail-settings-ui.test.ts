// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, reactive, ref, watch, Suspense } from 'vue'
import { createPinia } from 'pinia'
import { PiniaColada } from '@pinia/colada'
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
import MailAccountSettings from '../app/components/MailAccountSettings.vue'
import GroupwareSettings from '../app/components/GroupwareSettings.vue'
import GroupwarePreferences from '../app/components/GroupwarePreferences.vue'
import { defaultGroupwarePreferences } from '../shared/groupware'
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
  const destinations = { calendars: [{ id: 2, name: 'Work' }], addressBooks: [{ id: 3, name: 'People' }] }
  const request = vi.fn(async (url: string, options: { body: unknown }) => {
    const body = JSON.parse(JSON.stringify(options.body))
    return url === '/api/settings/groupware/preferences' ? { preferences: body, ...destinations } : body
  })
  vi.stubGlobal('useRequestFetch', () => async () => ({
    preferences: { ...defaultGroupwarePreferences },
    ...destinations,
  }))
  vi.stubGlobal('useNuxtData', () => ({ data: ref({ user: { accountId: 'fixture-settings' } }) }))
  vi.stubGlobal('$fetch', request)
  vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
  vi.stubGlobal('useFetch', async (url: string) => ({
    data: ref(
      url === '/api/settings/mail'
        ? preferences
        : url === '/api/status'
          ? { mail: { mailboxes: [{ path: 'Archive', selectable: true }] } }
          : url === '/api/settings/mail/accounts'
            ? {
                accounts: [
                  {
                    id: 1,
                    label: 'Work mail',
                    email: 'reader@example.test',
                    host: 'imap.example.test',
                    port: 993,
                    security: 'tls',
                    user: 'reader@example.test',
                    smtp: {
                      host: 'smtp.example.test',
                      port: 465,
                      security: 'tls',
                      user: 'reader@example.test',
                      useMailCredentials: true,
                      hasPassword: true,
                    },
                  },
                ],
              }
            : url === '/api/settings/groupware'
              ? {
                  accounts: [
                    {
                      id: 1,
                      kind: 'caldav',
                      label: 'Work calendars',
                      url: 'https://dav.example.test',
                      user: 'reader',
                      syncMinutes: null,
                      syncedAt: null,
                      error: null,
                      calendars: 2,
                      addressBooks: 0,
                    },
                  ],
                }
              : {
                  mail: { host: 'imap.example.test', user: 'reader@example.test' },
                  smtp: {
                    host: 'smtp.example.test',
                    port: 465,
                    security: 'tls',
                    useMailCredentials: true,
                    user: 'reader@example.test',
                    hasPassword: true,
                  },
                },
    ),
    error: ref(null),
  }))
  for (const [key, value] of Object.entries({ ref, reactive, computed, watch, useRoute, useRouter })) {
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
        plugins: [router, createPinia(), PiniaColada],
        components: {
          MailSettings,
          ConnectionSettings,
          MailAccountSettings,
          GroupwareSettings,
          GroupwarePreferences,
        },
        stubs: {
          AppearanceSettings: true,
          NotificationSettings: true,
          MailPrivacySettings: true,
          AISettings: true,
          AIProviderSettings: true,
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
        config: { errorHandler: error => errors.push(error), warnHandler: () => {} },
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
  it('opens each settings section at the top while retaining scroll in the current section', async () => {
    const app = await settings()
    await app.section('Accounts')
    const previous = wrapper!.get('.pane-scroll').element
    previous.scrollTop = 320
    await app.section('Accounts')
    expect(wrapper!.get('.pane-scroll').element).toBe(previous)
    expect(previous.scrollTop).toBe(320)
    await app.section('Notifications')
    expect(wrapper!.get('.pane-scroll').element).not.toBe(previous)
    expect(wrapper!.get('.pane-scroll').element.scrollTop).toBe(0)
    expect(app.request).not.toHaveBeenCalled()
    expect(app.errors).toEqual([])
  })
  it('saves groupware defaults and intervals, and clears defaults with valid select sentinels', async () => {
    const app = await settings()
    await app.section('Accounts')
    const preferences = wrapper!.getComponent(GroupwarePreferences)
    const selects = preferences.findAllComponents(SelectRoot)
    expect(selects).toHaveLength(3)
    selects[0]!.vm.$emit('update:modelValue', 2)
    selects[1]!.vm.$emit('update:modelValue', 3)
    selects[2]!.vm.$emit('update:modelValue', 15)
    await preferences.get('form').trigger('submit')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/groupware/preferences', {
      method: 'PUT',
      body: { defaultCalendarId: 2, defaultAddressBookId: 3, syncIntervalMinutes: 15 },
    })
    selects[0]!.vm.$emit('update:modelValue', 0)
    selects[1]!.vm.$emit('update:modelValue', 0)
    selects[2]!.vm.$emit('update:modelValue', 0)
    await preferences.get('form').trigger('submit')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/groupware/preferences', {
      method: 'PUT',
      body: { defaultCalendarId: null, defaultAddressBookId: null, syncIntervalMinutes: 0 },
    })
    expect(app.errors).toEqual([])
  })
  it('opens Accounts repeatedly, listing mail and groupware accounts and adding one by type', async () => {
    const app = await settings()
    for (let i = 0; i < 3; i++) {
      await app.section('Accounts')
      expect(wrapper!.text()).toContain('Reading')
      expect(wrapper!.text()).toContain('Work mail')
      expect(wrapper!.text()).toContain('imap.example.test:993')
      const groupware = wrapper!.getComponent(GroupwareSettings)
      expect(groupware.text()).toContain('Work calendars')
      expect(groupware.text()).toContain('2 calendars')
      await groupware.get('.gw-add').trigger('click')
      expect(groupware.findAll('.gw-kind').map(tile => tile.find('strong').text())).toEqual([
        'Nextcloud',
        'CalDAV',
        'CardDAV',
      ])
      await groupware.findAll('.gw-kind')[0]!.trigger('click')
      expect(groupware.text()).toContain('Connect Nextcloud')
      expect(groupware.text()).toContain('Create an app password in Nextcloud')
      await app.section('Notifications')
    }
    expect(app.errors).toEqual([])
  })

  it('saves detected folders as empty paths and allows choosing and clearing an override', async () => {
    const app = await settings({ archive: 'Archive' })
    await app.section('Accounts')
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
