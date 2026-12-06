// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import StatTile from '../app/components/StatTile.vue'

it('renders a linked activity card with its detail and meter', () => {
  const tile = mount(StatTile, {
    props: {
      label: 'Mail',
      icon: 'i-lucide-mail',
      tone: 'blue',
      value: 7,
      detail: 'messages',
      size: 'card',
      to: '/mail',
    },
    slots: { default: '<div role="progressbar"></div>' },
    global: {
      components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } },
      stubs: { UIcon: true },
    },
  })
  expect(tile.get('a').attributes('href')).toBe('/mail')
  expect(tile.get('strong').text()).toBe('7')
  expect(tile.text()).toContain('messages')
  expect(tile.find('[role=progressbar]').exists()).toBe(true)
})
