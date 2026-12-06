// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { computed, ref } from 'vue'
import QueuedWork from '../app/components/QueuedWork.vue'
import type { WorkKind } from '../shared/work-items'

const item = (kind: WorkKind) => ({
  kind,
  counts: { waiting: 3, running: 0, retrying: 0, failed: 0, done: 0, cancelled: 0 },
  nextAt: null,
  oldestAt: Date.now(),
  problems: [],
})
vi.mock('../app/composables/useAccountQuery', () => ({
  useAccountQuery: () => ({ data: ref([item('embed'), item('classify')]), refetch: vi.fn() }),
}))

afterEach(() => vi.unstubAllGlobals())
describe('Queued work', () => {
  it('names the settings section that paused each kind', () => {
    for (const [name, value] of Object.entries({ computed, ref })) {
      vi.stubGlobal(name, value)
    }
    vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
    vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
    const wrapper = mount(QueuedWork, {
      props: { paused: { embed: true, classify: true } },
      global: { stubs: { UIcon: true, UButton: true } },
    })
    expect(wrapper.findAll('.work-when').map(when => when.text())).toEqual([
      'Paused in Settings → Semantic search',
      'Paused in Settings → AI tagging',
    ])
    wrapper.unmount()
  })
})
