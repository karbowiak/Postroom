// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, DOMWrapper, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, reactive, ref, watch, Suspense } from 'vue'
import { accountQueries } from './helpers/queries'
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
  props: ['label', 'error'],
  setup(props, { slots }) {
    return () =>
      h('div', { 'data-field': props.label }, [
        slots.default?.(),
        props.error ? h('p', { class: 'field-error' }, props.error) : null,
      ])
  },
})
/** The settings row with this title. */
function row(scope: Pick<DOMWrapper<Element>, 'findAll'>, title: string) {
  const found = scope.findAll('.setting-row').find(node => node.find('.setting-copy strong').text() === title)
  expect(found, title).toBeDefined()
  return found!
}
async function choose(field: Pick<DOMWrapper<Element>, 'get'>, name: string) {
  await field.get('[role=combobox]').trigger('keydown', { key: 'Enter' })
  await flushPromises()
  const option = new DOMWrapper(document.body).findAll('[role=option]').find(node => node.text() === name)
  expect(option, name).toBeDefined()
  await option!.trigger('keydown', { key: 'Enter' })
  await flushPromises()
}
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
  const { plugins } = accountQueries(
    {},
    vi.fn(async (url: string) =>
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
            : { preferences: { ...defaultGroupwarePreferences }, ...destinations },
    ),
    'fixture-settings',
  )
  vi.stubGlobal('$fetch', request)
  vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
  vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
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
        plugins: [router, ...plugins],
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
          McpSettings: true,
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
          UInput: {
            props: ['modelValue'],
            template:
              '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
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
    await app.section('Mail')
    expect(wrapper!.get('.pane-scroll').element).not.toBe(previous)
    expect(wrapper!.get('.pane-scroll').element.scrollTop).toBe(0)
    expect(app.request).not.toHaveBeenCalled()
    expect(app.errors).toEqual([])
  })
  it('saves groupware defaults, intervals and the map setting as they change, and clears defaults with valid select sentinels', async () => {
    const app = await settings()
    await app.section('Calendar & contacts')
    const preferences = wrapper!.getComponent(GroupwarePreferences)
    const field = (label: string) => row(preferences, label)
    await choose(field('Default calendar'), 'Work')
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/groupware/preferences', {
      method: 'PUT',
      body: { ...defaultGroupwarePreferences, defaultCalendarId: 2 },
    })
    await choose(field('Default address book'), 'People')
    await choose(field('Default sync interval'), 'Every 15 minutes')
    expect(preferences.get('[role=status]').text()).toBe('Saved')
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/groupware/preferences', {
      method: 'PUT',
      body: { defaultCalendarId: 2, defaultAddressBookId: 3, syncIntervalMinutes: 15, showEventMaps: true },
    })
    await choose(field('Default calendar'), 'No preferred calendar')
    await choose(field('Default address book'), 'No preferred address book')
    await choose(field('Default sync interval'), 'Manual refresh only')
    preferences.getComponent({ name: 'USwitch' }).vm.$emit('update:modelValue', false)
    await flushPromises()
    expect(app.request).toHaveBeenCalledTimes(7)
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/groupware/preferences', {
      method: 'PUT',
      body: {
        defaultCalendarId: null,
        defaultAddressBookId: null,
        syncIntervalMinutes: 0,
        showEventMaps: false,
      },
    })
    expect(app.errors).toEqual([])
  })
  it('lists every account with what it covers, and adds one by provider', async () => {
    const app = await settings()
    for (let i = 0; i < 3; i++) {
      await app.section('Accounts')
      const accounts = wrapper!.getComponent(AccountsSettings)
      const mail = accounts.get('li[data-account="1"]')
      const calendar = accounts.get('li[data-account="2"]')
      expect(mail.text()).toContain('Work mail')
      expect(mail.text()).toContain('imap.example.test')
      expect(calendar.text()).toContain('Work calendars')
      expect(calendar.text()).toContain('2 calendars')
      await accounts
        .findAll('button')
        .find(button => button.text() === 'Add another account')!
        .trigger('click')
      expect(
        accounts
          .findAll('button[data-provider] strong')
          .map(label => label.text())
          .sort(),
      ).toEqual(
        [
          'iCloud',
          'Fastmail',
          'Gmail',
          'Yahoo',
          'Nextcloud',
          'Other mail (IMAP)',
          'Other calendar (CalDAV)',
          'Other contacts (CardDAV)',
        ].sort(),
      )
      await accounts.get('[data-provider="nextcloud"]').trigger('click')
      expect(accounts.text()).toContain('Create an app password in Nextcloud')
      await accounts
        .findAll('button')
        .find(button => button.text() === 'Back')!
        .trigger('click')
      await accounts.get('[data-provider="icloud"]').trigger('click')
      expect(accounts.text()).toContain('app-specific password')
      await app.section('Mail')
    }
    expect(app.errors).toEqual([])
  })

  it('renames an account from its card', async () => {
    const app = await settings()
    await app.section('Accounts')
    const card = wrapper!.get('li[data-account="1"]')
    await card.get('[aria-label="Rename Work mail"]').trigger('click')
    const input = card.get<HTMLInputElement>('input[aria-label="Account name"]')
    expect(input.element.value).toBe('Work mail')
    await input.setValue('Day job')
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
    const card = wrapper!.get('li[data-account="1"]')
    await card
      .findAll('button')
      .find(button => button.text() === 'Edit')!
      .trigger('click')
    const field = (label: string) => card.get(`[data-field="${label}"]`).get('input')
    await field('IMAP server').setValue('changed.example.test')
    await flushPromises()
    expect(field('Password or app password').attributes('required')).toBeDefined()
    await field('Password or app password').setValue('new-password')
    await card.get('form.service-form').trigger('submit')
    await flushPromises()
    expect(app.request.mock.lastCall?.[1].body).toMatchObject({ password: 'new-password', smtp: undefined })
  })

  it('chooses special folders per mailbox, and keeps them out of the shared mail settings', async () => {
    const app = await settings({ archive: 'Archive' })
    await app.section('Accounts')
    const card = wrapper!.get('li[data-account="1"]')
    await card
      .findAll('button')
      .find(button => button.text() === 'Edit')!
      .trigger('click')
    const archive = card.get('[data-field="Archive"]')
    expect(archive.get('[role=combobox]').text()).toBe('Archive')
    await choose(archive, 'Detect from server')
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
    await choose(card.get('[data-field="Archive"]'), 'Archive')
    await flushPromises()
    await card.get('form.service-form').trigger('submit')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail/accounts/1', {
      method: 'PUT',
      body: expect.objectContaining({ folders: expect.objectContaining({ archive: 'Archive' }) }),
    })
    await app.section('Mail')
    const mail = wrapper!.getComponent(MailSettings)
    mail.getComponent({ name: 'USwitch' }).vm.$emit('update:modelValue', !defaultMailPreferences.mirrorLabels)
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail', {
      method: 'PUT',
      body: {
        markReadDelay: defaultMailPreferences.markReadDelay,
        mirrorLabels: !defaultMailPreferences.mirrorLabels,
      },
    })
    expect(app.errors).toEqual([])
  })

  it('saves reading and composing on their own, the signature after a pause or on blur', async () => {
    const app = await settings()
    await app.section('Mail')
    const mail = wrapper!.getComponent(MailSettings)
    await choose(row(mail, 'Undo send window'), '20 seconds')
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail', {
      method: 'PUT',
      body: { sendDelay: 20, signature: defaultMailPreferences.signature },
    })
    const signature = mail.getComponent({ name: 'UTextarea' })
    signature.vm.$emit('update:modelValue', 'Ada')
    await flushPromises()
    expect(app.request).toHaveBeenCalledTimes(1)
    signature.vm.$emit('blur')
    await flushPromises()
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail', {
      method: 'PUT',
      body: { sendDelay: 20, signature: 'Ada' },
    })
    signature.vm.$emit('update:modelValue', 'x'.repeat(10_001))
    signature.vm.$emit('blur')
    await flushPromises()
    expect(app.request).toHaveBeenCalledTimes(2)
    expect(row(mail, 'Signature').get('.setting-error').text()).toBe('Use at most 10,000 characters.')
    expect(app.errors).toEqual([])
  })

  it('puts the mail controls back and offers a retry when a save fails', async () => {
    const app = await settings()
    app.request.mockRejectedValueOnce({ data: { message: 'Mail settings are busy.' } })
    await app.section('Mail')
    const mail = wrapper!.getComponent(MailSettings)
    const toggle = mail.getComponent({ name: 'USwitch' })
    toggle.vm.$emit('update:modelValue', !defaultMailPreferences.mirrorLabels)
    await flushPromises()
    expect(toggle.attributes('model-value')).toBe(String(defaultMailPreferences.mirrorLabels))
    expect(mail.text()).toContain('Mail settings are busy.')
    await mail
      .findAll('button')
      .find(button => button.text() === 'Retry')!
      .trigger('click')
    await flushPromises()
    expect(app.request).toHaveBeenCalledTimes(2)
    expect(app.request).toHaveBeenLastCalledWith('/api/settings/mail', {
      method: 'PUT',
      body: expect.objectContaining({ mirrorLabels: !defaultMailPreferences.mirrorLabels }),
    })
    expect(app.errors).toEqual([])
  })
})
