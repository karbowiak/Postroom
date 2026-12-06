// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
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
