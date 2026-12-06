// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import AccountNotices from '../app/components/AccountNotices.vue'

afterEach(() => vi.unstubAllGlobals())

function notice(view: string, mailConnected: boolean) {
  vi.stubGlobal('useNuxtData', () => ({ data: ref({ user: { mailConnected } }) }))
  return mount(AccountNotices, {
    props: { view },
    global: { stubs: { UIcon: true, UButton: { template: '<a class="connect"><slot /></a>' } } },
  })
}

it('asks to connect a mailbox outside Mail and Settings, as one group', () => {
  const calendar = notice('calendar', false)
  expect(calendar.get('.account-notice-group').text()).toBe(
    'Connect your mailbox to start indexing your mail.Connect mailbox',
  )
  expect(calendar.get('.account-notice-group .connect').text()).toBe('Connect mailbox')
  // Mail shows the missing mailbox as its own empty state.
  expect(notice('mail', false).find('.account-notice').exists()).toBe(false)
  expect(notice('settings', false).find('.account-notice').exists()).toBe(false)
  expect(notice('calendar', true).find('.account-notice').exists()).toBe(false)
})
