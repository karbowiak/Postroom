// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { DrawerRoot, DrawerContent, DrawerTitle, DrawerTrigger, DrawerClose } from '../packages/reka-drawer'

let wrapper: VueWrapper<any> | undefined
afterEach(() => {
  wrapper?.unmount()
  document.body.innerHTML = ''
})
function drawer(dismissible = true, direction: 'bottom' | 'right' = 'bottom') {
  const Fixture = defineComponent({
    setup() {
      const open = ref(false)
      return () =>
        h(
          DrawerRoot,
          {
            open: open.value,
            dismissible,
            direction,
            'onUpdate:open': value => {
              open.value = value
            },
          },
          () => [
            h(DrawerTrigger, null, () => ['Open drawer']),
            h(DrawerContent, null, () => [
              h(DrawerTitle, null, () => ['Account settings']),
              h(DrawerClose, null, () => ['Close drawer']),
            ]),
          ],
        )
    },
  })
  wrapper = mount(Fixture, { attachTo: document.body })
  return wrapper
}
describe('Maintained Reka Drawer integration', () => {
  it('opens an accessible drawer and restores focus after an explicit close', async () => {
    const view = drawer()
    const trigger = view.get('button')
    ;(trigger.element as HTMLElement).focus()
    await trigger.trigger('click')
    await flushPromises()
    const dialog = view.get('[role=dialog]')
    expect(dialog.attributes('data-swipe-direction')).toBe('down')
    expect(document.getElementById(dialog.attributes('aria-labelledby'))?.textContent).toBe(
      'Account settings',
    )
    await dialog.get('button').trigger('click')
    await flushPromises()
    expect(view.find('[role=dialog]').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
  })
  it('retains Escape dismissal and maps horizontal placement', async () => {
    const view = drawer(true, 'right')
    await view.get('button').trigger('click')
    await flushPromises()
    expect(view.get('[role=dialog]').attributes('data-swipe-direction')).toBe('right')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    expect(view.find('[role=dialog]').exists()).toBe(false)
  })
  it('blocks implicit dismissal while preserving the explicit close action', async () => {
    const view = drawer(false)
    await view.get('button').trigger('click')
    await flushPromises()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    expect(view.find('[role=dialog]').exists()).toBe(true)
    await view.get('[role=dialog] button').trigger('click')
    await flushPromises()
    expect(view.find('[role=dialog]').exists()).toBe(false)
  })
})
