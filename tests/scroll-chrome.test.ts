// @vitest-environment happy-dom
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { scrollChromeStep, useScrollChrome } from '../app/composables/useScrollChrome'

const view = (top: number, max = 4000) => ({ top, max })

function stubPhone(matches: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Phone bars on scroll', () => {
  it('hides after a scroll down and shows again after a scroll up', () => {
    let state = scrollChromeStep(false, 0, 100, view(110))
    expect(state).toEqual({ hidden: false, travel: 10 })
    state = scrollChromeStep(state.hidden, state.travel, 110, view(130))
    expect(state).toEqual({ hidden: true, travel: 30 })
    state = scrollChromeStep(state.hidden, state.travel, 130, view(120))
    expect(state).toEqual({ hidden: true, travel: -10 })
    state = scrollChromeStep(state.hidden, state.travel, 120, view(96))
    expect(state).toEqual({ hidden: false, travel: -34 })
  })

  it('always shows near the top of a view', () => {
    expect(scrollChromeStep(true, 200, 300, view(40))).toEqual({ hidden: false, travel: 0 })
  })

  it('keeps the bars hidden when hiding them pulls a view at its end back up', () => {
    expect(scrollChromeStep(true, 80, 1000, view(908, 908))).toEqual({ hidden: true, travel: 0 })
  })

  it('ignores sideways scrolls', () => {
    expect(scrollChromeStep(true, 40, 500, view(500))).toEqual({ hidden: true, travel: 40 })
  })

  it('follows scrolls under its root on a phone, unless disabled', async () => {
    stubPhone(true)
    const enabled = ref(true)
    let hidden = ref(false)
    const Shell = defineComponent({
      setup() {
        const root = ref<HTMLElement | null>(null)
        hidden = useScrollChrome(root, () => enabled.value).hidden
        return () => h('div', { ref: root }, [h('div', { class: 'scroller' })])
      },
    })
    const wrapper = mount(Shell, { attachTo: document.body })
    const scroller = wrapper.get('.scroller').element as HTMLElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 4000 })
    const scrollTo = (top: number) => {
      scroller.scrollTop = top
      scroller.dispatchEvent(new Event('scroll'))
    }
    scrollTo(300)
    await nextTick()
    expect(hidden.value).toBe(true)
    scrollTo(250)
    expect(hidden.value).toBe(false)
    scrollTo(400)
    expect(hidden.value).toBe(true)
    enabled.value = false
    scrollTo(500)
    expect(hidden.value).toBe(false)
    wrapper.unmount()
  })

  it('never hides above phone width', () => {
    stubPhone(false)
    let hidden = ref(false)
    const Shell = defineComponent({
      setup() {
        const root = ref<HTMLElement | null>(null)
        hidden = useScrollChrome(root, () => true).hidden
        return () => h('div', { ref: root }, [h('div', { class: 'scroller' })])
      },
    })
    const wrapper = mount(Shell, { attachTo: document.body })
    const scroller = wrapper.get('.scroller').element as HTMLElement
    scroller.scrollTop = 600
    scroller.dispatchEvent(new Event('scroll'))
    expect(hidden.value).toBe(false)
    wrapper.unmount()
  })
})
