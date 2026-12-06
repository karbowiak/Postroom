// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, reactive, ref, Suspense, watch, type Component } from 'vue'
import ProfileSettings from '../app/components/ProfileSettings.vue'
import SecuritySettings from '../app/components/SecuritySettings.vue'
import SessionSettings from '../app/components/SessionSettings.vue'
import AdminUsersSettings from '../app/components/AdminUsersSettings.vue'
import AuditLogSettings from '../app/components/AuditLogSettings.vue'
import { accountQueries } from './helpers/queries'

vi.mock('@simplewebauthn/browser', () => ({ browserSupportsWebAuthn: () => true }))
afterEach(() => vi.unstubAllGlobals())

const profile = {
  email: 'ada@example.test',
  name: 'Ada Lovelace',
  role: 'admin',
  passwordChangedAt: null,
  totp: { enabled: false, recoveryCodesLeft: 0 },
  passkeys: [],
}
const data: Record<string, object> = {
  '/api/account': profile,
  '/api/account/sessions': [
    { id: 'this-browser', current: true, userAgent: 'Firefox', expiresAt: Date.now() + 60_000 },
  ],
  '/api/admin/users': [{ id: 'fixture', ...profile, created_at: Date.now(), session_count: 1 }],
  '/api/admin/overview': { users: { active: 1 }, queue: {}, invites: 0, signup: 'invite' },
  '/api/admin/invites': [],
  '/api/admin/audit': [
    {
      id: 1,
      actor_email: profile.email,
      action: 'user.enable',
      target_email: 'grace@example.test',
      created_at: Date.now(),
    },
  ],
}
async function render(component: Component) {
  for (const [name, value] of Object.entries({ computed, onMounted, reactive, ref, watch })) {
    vi.stubGlobal(name, value)
  }
  vi.stubGlobal('useState', (_key: string, initial: () => unknown) => ref(initial()))
  vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
  const fixture = accountQueries(
    {},
    vi.fn(async url => data[url] ?? {}),
  )
  const wrapper = mount(defineComponent({ setup: () => () => h(Suspense, null, () => h(component)) }), {
    global: {
      plugins: fixture.plugins,
      stubs: {
        UButton: { template: '<button type="button"><slot /></button>' },
        UBadge: { template: '<span><slot /></span>' },
        UFormField: { template: '<label><slot /></label>' },
        UInput: { props: ['modelValue'], template: '<input :value="modelValue" />' },
        UIcon: true,
        UDropdownMenu: true,
        USelect: true,
        USwitch: true,
      },
    },
  })
  await flushPromises()
  return { wrapper, request: fixture.request }
}

it('fills the profile name and sign-in email', async () => {
  const { wrapper, request } = await render(ProfileSettings)
  expect(request).not.toHaveBeenCalledWith('/api/account/sessions')
  expect(wrapper.text()).toContain(profile.email)
  expect(wrapper.get<HTMLInputElement>('input[autocomplete=name]').element.value).toBe(profile.name)
  wrapper.unmount()
})

it('shows password, authenticator and passkey settings together', async () => {
  const { wrapper } = await render(SecuritySettings)
  expect(wrapper.get('.account-settings').text()).toContain('Add a passkey')
  expect(wrapper.findAll('input[autocomplete=new-password]')).toHaveLength(2)
  wrapper.unmount()
})

it('lists the current session and offers to sign out', async () => {
  const { wrapper } = await render(SessionSettings)
  expect(wrapper.get('.session-list').text()).toContain('This browser')
  expect(wrapper.text()).toContain(profile.email)
  await wrapper
    .findAll('button')
    .find(button => button.text() === 'Sign out')!
    .trigger('click')
  expect(wrapper.getComponent(SessionSettings).emitted('signOut')).toEqual([[]])
  wrapper.unmount()
})

it('shows users and invite controls', async () => {
  const { wrapper, request } = await render(AdminUsersSettings)
  expect(request).not.toHaveBeenCalledWith('/api/admin/audit')
  expect(wrapper.get('.admin-users').text()).toContain(profile.name)
  expect(wrapper.find('form.admin-invite-form').exists()).toBe(true)
  wrapper.unmount()
})

it('shows the recorded administrative action', async () => {
  const { wrapper, request } = await render(AuditLogSettings)
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/admin/audit'])
  expect(wrapper.get('.admin-audit').text()).toContain('enabled grace@example.test')
  wrapper.unmount()
})

it('saves the name when the field loses focus, without a Save button', async () => {
  const { wrapper } = await render(ProfileSettings)
  const save = vi.fn(async () => ({}))
  vi.stubGlobal('$fetch', save)
  expect(wrapper.findAll('button').map(button => button.text())).not.toContain('Save')
  const name = wrapper.getComponent('input[autocomplete=name]') as VueWrapper
  name.vm.$emit('update:modelValue', 'Ada King')
  name.vm.$emit('blur')
  await flushPromises()
  expect(save).toHaveBeenCalledWith('/api/account', { method: 'PATCH', body: { name: 'Ada King' } })
  expect(wrapper.text()).toContain('Saved')
  wrapper.unmount()
})

it('opens sign-up as soon as the switch changes', async () => {
  const { wrapper } = await render(AdminUsersSettings)
  const save = vi.fn(async () => ({}))
  vi.stubGlobal('$fetch', save)
  wrapper.getComponent({ name: 'USwitch' }).vm.$emit('update:modelValue', true)
  await flushPromises()
  expect(save).toHaveBeenCalledWith('/api/admin/settings', { method: 'PUT', body: { signup: 'open' } })
  wrapper.unmount()
})
