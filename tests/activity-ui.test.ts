// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { computed, ref } from 'vue'
import ActivityView from '../app/components/ActivityView.vue'

vi.mock('../app/composables/useAccountQuery', () => ({ useAccountQuery: () => ({ data: ref(null) }) }))

afterEach(() => vi.unstubAllGlobals())
const run = (id: number) => ({
  id: String(id),
  source: id % 2 ? 'mail' : 'groupware',
  status: 'success',
  processed: 4,
  started_at: '2026-10-31T12:00:00Z',
  finished_at: '2026-10-31T12:01:00Z',
  detail: null,
  error: null,
})
function activity(runs = [run(1)]) {
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('ref', ref)
  return mount(ActivityView, {
    props: { status: { runs } },
    global: {
      stubs: {
        UIcon: true,
        MailWriteActivity: true,
        QueuedWork: true,
        NuxtLink: { template: '<a><slot /></a>' },
        UButton: { template: '<button><slot /></button>' },
      },
    },
  })
}
describe('Activity run history', () => {
  it('shows a short history without also claiming there are no runs', () => {
    const wrapper = activity()
    expect(wrapper.findAll('.run-item')).toHaveLength(1)
    expect(wrapper.text()).not.toContain('No runs yet')
    expect(wrapper.find('.activity-more').exists()).toBe(false)
    wrapper.unmount()
  })
  it('shows the empty state only for an empty history', () => {
    const wrapper = activity([])
    expect(wrapper.text()).toContain('No runs yet')
    expect(wrapper.find('.run-list').exists()).toBe(false)
    wrapper.unmount()
  })
  it('expands and collapses a long history without changing account data', async () => {
    const wrapper = activity(Array.from({ length: 7 }, (_, index) => run(index + 1)))
    expect(wrapper.findAll('.run-item')).toHaveLength(5)
    await wrapper.get('.activity-more').trigger('click')
    expect(wrapper.findAll('.run-item')).toHaveLength(7)
    expect(wrapper.text()).not.toContain('No runs yet')
    await wrapper.get('.activity-more').trigger('click')
    expect(wrapper.findAll('.run-item')).toHaveLength(5)
    wrapper.unmount()
  })
})
