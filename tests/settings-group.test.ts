// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import { h, nextTick, ref } from 'vue'
import type { AutosaveState } from '../app/composables/useAutosave'
import SettingsGroup from '../app/components/SettingsGroup.vue'
import SettingsRow from '../app/components/SettingsRow.vue'

it('labels each group with its own heading and renders its action and content', () => {
  const group = mount(SettingsGroup, {
    props: { title: 'Search', titleHidden: true, description: 'Search settings' },
    slots: { actions: '<button>Save</button>', default: 'Content' },
  })
  expect(group.get('h2.sr-only').attributes('id')).toBe(group.attributes('aria-labelledby'))
  expect(group.get('h2').text()).toBe('Search')
  expect(group.get('.settings-section-heading button').text()).toBe('Save')
  expect(group.get('p').text()).toBe('Search settings')
  expect(group.text()).toContain('Content')
})

it('preserves row copy, a stacked layout and its control', () => {
  const row = mount(SettingsRow, {
    props: { title: 'Typeface', description: 'Menu font', stacked: true },
    slots: { default: '<select></select>' },
  })
  expect(row.classes()).toContain('setting-row-stacked')
  expect(row.get('strong').text()).toBe('Typeface')
  expect(row.get('span').text()).toBe('Menu font')
  expect(row.find('select').exists()).toBe(true)
})

it('shows the save state of an autosaved group, with a retry after a failure', async () => {
  const state = ref<AutosaveState>('saving')
  const error = ref('')
  const retry = vi.fn()
  const group = mount(SettingsGroup, {
    props: { title: 'Reading', autosave: { state, error, retry } },
    global: {
      stubs: { UIcon: true, UButton: { template: '<button><slot /></button>' } },
    },
  })
  expect(group.get('[role=status]').text()).toBe('Saving…')
  state.value = 'saved'
  await nextTick()
  expect(group.get('[role=status]').text()).toBe('Saved')
  state.value = 'error'
  error.value = 'Could not save reading settings.'
  await nextTick()
  expect(group.get('[role=status]').text()).toContain('Could not save reading settings.')
  await group.get('[role=status] button').trigger('click')
  expect(retry).toHaveBeenCalledOnce()
})

it('toggles its only switch from anywhere on the row', async () => {
  const toggled = vi.fn()
  const row = mount(SettingsRow, {
    props: { title: 'Allow MCP clients', description: 'Turn off access for all MCP clients.' },
    slots: { default: () => h('button', { role: 'switch', onClick: toggled }) },
  })
  await row.get('strong').trigger('click')
  await row.get('.setting-copy span').trigger('click')
  expect(toggled).toHaveBeenCalledTimes(2)
  const busy = mount(SettingsRow, {
    props: { title: 'Two controls' },
    slots: { default: () => [h('button', { role: 'switch', onClick: toggled }), h('button', 'Test')] },
  })
  await busy.get('strong').trigger('click')
  expect(toggled).toHaveBeenCalledTimes(2)
})
