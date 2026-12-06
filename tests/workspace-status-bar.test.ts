// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { computed } from 'vue'
import WorkspaceStatusBar from '../app/components/WorkspaceStatusBar.vue'
import type { WorkspaceStatus } from '../app/types/api'

afterEach(() => vi.unstubAllGlobals())

function bar(accounts: number, groupware: boolean) {
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('useWorkspaceStore', () => ({ socketState: 'live' }))
  const status = {
    runs: [],
    mail: {
      accounts: Array.from({ length: accounts }, (_, id) => ({ id })),
      messages: 4,
      remoteMessages: 4,
      live: { state: 'connecting', idling: false, connected: false },
    },
    groupware: { configured: groupware, label: 'Groupware' },
    embeddings: { queue: { done: 0, queued: 0, running: 0, retry: 0, failed: 0 } },
  } as unknown as WorkspaceStatus
  return mount(WorkspaceStatusBar, {
    props: { status },
    global: { stubs: { UIcon: true, NuxtLink: { template: '<a><slot /></a>' } } },
  })
}

it('shows a neutral No mailbox and no counters before a mailbox exists', () => {
  const empty = bar(0, false)
  expect(empty.text()).toContain('No mailbox')
  expect(empty.text()).not.toContain('Mail connecting')
  expect(empty.text()).not.toContain('mails')
  expect(empty.text()).not.toContain('embedded')
  expect(empty.findAll('.status-idle')).toHaveLength(2)
  expect(empty.find('.status-busy').exists()).toBe(false)
  const connected = bar(1, true)
  expect(connected.text()).toContain('4 / 4 mails')
  expect(connected.text()).not.toContain('No mailbox')
  expect(connected.find('.status-idle').exists()).toBe(false)
})
