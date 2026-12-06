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
import AccountsSettings from '../app/components/AccountsSettings.vue'
import MailServiceForm from '../app/components/MailServiceForm.vue'
import GroupwareServiceForm from '../app/components/GroupwareServiceForm.vue'
import PresetAccountForm from '../app/components/PresetAccountForm.vue'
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
  vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
  vi.stubGlobal('useFetch', async (url: string) => ({
    data: ref(
      url === '/api/settings/mail'
        ? preferences
        : url === '/api/status'
          ? { mail: { mailboxes: [{ mail_account_id: 1, path: 'Archive', selectable: true }] } }
          : url === '/api/settings/accounts'
            ? {
                accounts: [
                  {
                    id: 1,
                    provider: 'imap',
                    label: 'Work mail',
                    mail: [
                      {
                        id: 1,
                        label: 'Work mail',
                        email: 'reader@example.test',
                        host: 'imap.example.test',
                        port: 993,
                        security: 'tls',
                        user: 'reader@example.test',
                        position: 0,
                        folders: { ...folders },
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
                    groupware: [],
                  },
                  {
                    id: 2,
                    provider: 'caldav',
                    label: 'Work calendars',
                    mail: [],
                    groupware: [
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
    refresh: vi.fn(),
  }))
  for (const [key, value] of Object.entries({ ref, reactive, computed, watch, useRoute, useRouter })) {
    vi.stubGlobal(key, value)
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/settings/:section?', component: SettingsView }],
  })
  await router.push('/settings/profile')
  await router.isReady()
  wrapper = mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(SettingsView) }) }),
    {
      attachTo: document.body,
      global: {
        plugins: [router, createPinia(), PiniaColada],
        components: {
          MailSettings,
          AccountsSettings,
          MailServiceForm,
          GroupwareServiceForm,
          PresetAccountForm,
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
          UCheckbox: true,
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
  it('lists every account with what it covers, and adds one by provider', async () => {
    const app = await settings()
    for (let i = 0; i < 3; i++) {
      await app.section('Accounts')
      const accounts = wrapper!.getComponent(AccountsSettings)
      expect(accounts.text()).toContain('Reading')
      const cards = accounts.findAll('.account-card')
      expect(cards.map(card => card.find('strong').text())).toEqual(['Work mail', 'Work calendars'])
      expect(cards[0]!.findAll('.account-cover').map(label => label.text())).toEqual(['Mail'])
      expect(cards[1]!.findAll('.account-cover').map(label => label.text())).toEqual(['Calendar'])
      expect(cards[0]!.text()).toContain('imap.example.test')
      expect(cards[1]!.text()).toContain('2 calendars')
      await accounts.get('.account-add').trigger('click')
      expect(accounts.findAll('.account-kind').map(tile => tile.find('strong').text())).toEqual([
        'iCloud',
        'Fastmail',
        'Gmail',
        'Yahoo',
        'Nextcloud',
        'Other mail (IMAP)',
        'Other calendar (CalDAV)',
        'Other contacts (CardDAV)',
      ])
      await accounts.get('[data-provider="nextcloud"]').trigger('click')
      expect(accounts.text()).toContain('Create an app password in Nextcloud')
      await accounts.find('.account-panel-head button').trigger('click')
      await accounts.get('[data-provider="icloud"]').trigger('click')
      expect(accounts.text()).toContain('app-specific password')
      await app.section('Notifications')
    }
    expect(app.errors).toEqual([])
  })

  it('renames an account from its card', async () => {
    const app = await settings()
    await app.section('Accounts')
    const card = wrapper!.get('.account-card')
    await card.get('[aria-label="Rename Work mail"]').trigger('click')
    const input = card.get('.account-rename').findComponent({ name: 'UInput' })
    expect(input.attributes('modelvalue') ?? input.props('modelValue')).toBe('Work mail')
    input.vm.$emit('update:modelValue', 'Day job')
    await card.get('form.account-rename').trigger('submit')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/accounts/1', {
      method: 'PATCH',
      body: { label: 'Day job' },
    })
    expect(card.find('.account-rename').exists()).toBe(false)
    expect(app.errors).toEqual([])
  })

  it('requires a password for a replacement login and leaves untouched SMTP settings implicit', async () => {
    const app = await settings()
    await app.section('Accounts')
    const card = wrapper!.get('.account-card')
    await card
      .findAll('button')
      .find(button => button.text() === 'Edit')!
      .trigger('click')
    const field = (label: string) => card.get(`[data-field="${label}"]`).getComponent({ name: 'UInput' })
    field('IMAP server').vm.$emit('update:modelValue', 'changed.example.test')
    await flushPromises()
    expect(field('Password or app password').attributes('required')).toBeDefined()
    field('Password or app password').vm.$emit('update:modelValue', 'new-password')
    await card.get('form.service-form').trigger('submit')
    await flushPromises()
    expect(app.request.mock.lastCall?.[1].body).toMatchObject({ password: 'new-password', smtp: undefined })
  })

  it('chooses special folders per mailbox, and keeps them out of the shared mail settings', async () => {
    const app = await settings({ archive: 'Archive' })
    await app.section('Accounts')
    const card = wrapper!.get('.account-card')
    await card
      .findAll('button')
      .find(button => button.text() === 'Edit')!
      .trigger('click')
    const archive = card.get('[data-field="Archive"]').getComponent(SelectRoot)
    expect(archive.props()).toHaveProperty('modelValue', 'Archive')
    archive.vm.$emit('update:modelValue', 0)
    await flushPromises()
    await card.get('form.service-form').trigger('submit')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail/accounts/1', {
      method: 'PUT',
      body: expect.objectContaining({ folders: { archive: '', trash: '', junk: '', sent: '', drafts: '' } }),
    })
    await card
      .findAll('button')
      .find(button => button.text() === 'Edit')!
      .trigger('click')
    card.get('[data-field="Archive"]').getComponent(SelectRoot).vm.$emit('update:modelValue', 'Archive')
    await flushPromises()
    await card.get('form.service-form').trigger('submit')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail/accounts/1', {
      method: 'PUT',
      body: expect.objectContaining({ folders: expect.objectContaining({ archive: 'Archive' }) }),
    })
    await wrapper!.get('form.settings-stack').trigger('submit')
    await flushPromises()
    const { folders: _folders, ...shared } = defaultMailPreferences
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail', { method: 'PUT', body: shared })
    expect(app.errors).toEqual([])
  })
})
