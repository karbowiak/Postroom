// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import PersonAvatar from '../app/components/PersonAvatar.vue'
import { personHue } from '../app/utils/people'

it('uses the display name for initials and the identity key for colour, then renders a decorative photo', async () => {
  const wrapper = mount(PersonAvatar, {
    props: { name: 'Casey Lee', hueKey: 'casey@example.test', size: 'lg' },
  })
  expect(wrapper.text()).toBe('CL')
  expect(wrapper.attributes('style')).toContain(String(personHue('casey@example.test')['--avatar-h']))
  expect(wrapper.classes()).toContain('avatar-lg')
  await wrapper.setProps({ photo: '/photo' })
  expect(wrapper.text()).toBe('')
  expect(wrapper.get('img').attributes()).toMatchObject({ src: '/photo', alt: '' })
})
