// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { bindShortcuts, shortcuts, useHotkeys, type Hotkey } from '../app/composables/useHotkeys'

let wrapper: VueWrapper
function setup(hotkeys: Hotkey[]) {
  let binding!: ReturnType<typeof useHotkeys>
  wrapper = mount(
    defineComponent({
      setup() {
        binding = useHotkeys(hotkeys)
        return () => h('div')
      },
    }),
    { attachTo: document.body },
  )
  return binding
}
function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}
const hotkey = (keys: string | string[], handler = vi.fn(), extra: Partial<Hotkey> = {}): Hotkey => ({
  keys,
  description: 'test',
  group: 'General',
  handler,
  ...extra,
})

beforeEach(() => {
  vi.useFakeTimers()
  document.body.innerHTML = ''
})
afterEach(() => {
  wrapper?.unmount()
  vi.useRealTimers()
})

describe('useHotkeys', () => {
  it('runs handlers for single keys, named keys and shifted arrows', () => {
    const j = vi.fn()
    const esc = vi.fn()
    const arrow = vi.fn()
    setup([hotkey('j', j), hotkey('Escape', esc), hotkey('shift+ArrowDown', arrow)])
    expect(press('j').defaultPrevented).toBe(true)
    press('Escape')
    press('ArrowDown')
    press('ArrowDown', { shiftKey: true })
    expect([j, esc, arrow].map(fn => fn.mock.calls.length)).toEqual([1, 1, 1])
  })

  it('ignores keys with browser modifiers and while typing', () => {
    const handler = vi.fn()
    setup([hotkey('j', handler)])
    press('j', { metaKey: true })
    document.body.insertAdjacentHTML('beforeend', '<input id="a"><textarea id="b"></textarea>')
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="c" contenteditable="true"><span id="d"></span></div>',
    )
    for (const id of ['a', 'b', 'd']) press('j', {}, document.getElementById(id)!)
    expect(handler).not.toHaveBeenCalled()
  })

  it('ignores keys while a dialog is open unless allowed', () => {
    const blocked = vi.fn()
    const allowed = vi.fn()
    setup([hotkey('j', blocked), hotkey('k', allowed, { allowInDialog: true })])
    document.body.insertAdjacentHTML('beforeend', '<section role="dialog"></section>')
    press('j')
    press('k')
    expect(blocked).not.toHaveBeenCalled()
    expect(allowed).toHaveBeenCalledTimes(1)
  })

  it('navigates the calendar with Alt+arrows and respects editing and dialog focus', () => {
    const previous = vi.fn()
    const next = vi.fn()
    setup(bindShortcuts({ 'calendar-previous': { handler: previous }, 'calendar-next': { handler: next } }))
    press('ArrowLeft', { altKey: true })
    expect(press('ArrowRight', { altKey: true }).defaultPrevented).toBe(true)
    document.body.insertAdjacentHTML('beforeend', '<select></select><div contenteditable="true"></div>')
    for (const field of document.querySelectorAll('select, [contenteditable]')) {
      press('ArrowLeft', { altKey: true }, field)
    }
    document.body.insertAdjacentHTML('beforeend', '<section role="dialog"></section>')
    press('ArrowRight', { altKey: true })
    expect(previous).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledOnce()
  })

  it('respects when()', () => {
    const handler = vi.fn()
    let enabled = false
    setup([hotkey('j', handler, { when: () => enabled })])
    press('j')
    enabled = true
    press('j')
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('binds the exclamation key to Move to Junk with the same guards as Trash', () => {
    const junk = vi.fn()
    const trash = vi.fn()
    let hasMailTarget = false
    const when = () => hasMailTarget
    setup(bindShortcuts({ junk: { handler: junk, when }, trash: { handler: trash, when } }))

    expect(press('!', { shiftKey: true }).defaultPrevented).toBe(false)
    expect(press('Delete').defaultPrevented).toBe(false)
    hasMailTarget = true
    expect(press('!', { shiftKey: true }).defaultPrevented).toBe(true)
    expect(press('Delete').defaultPrevented).toBe(true)
    press('1')
    press('!', { shiftKey: true, ctrlKey: true })
    const field = document.body.appendChild(document.createElement('input'))
    press('!', { shiftKey: true }, field)
    press('Delete', {}, field)
    document.body.insertAdjacentHTML('beforeend', '<section role="dialog"></section>')
    press('!', { shiftKey: true })
    press('Delete')
    expect(junk).toHaveBeenCalledOnce()
    expect(trash).toHaveBeenCalledOnce()
  })

  it('applies the same navigation and dialog guards to validated frame shortcuts', () => {
    const next = vi.fn()
    const close = vi.fn()
    let enabled = false
    const { handleKeydown } = setup([hotkey('j', next, { when: () => enabled }), hotkey('Escape', close)])
    const forward = (key: string) => handleKeydown(new KeyboardEvent('keydown', { key }))
    forward('j')
    expect(next).not.toHaveBeenCalled()
    enabled = true
    forward('j')
    expect(next).toHaveBeenCalledTimes(1)
    document.body.insertAdjacentHTML('beforeend', '<section role="dialog"></section>')
    forward('j')
    forward('Escape')
    expect(next).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    document.querySelector('[role=dialog]')!.remove()
    forward('Escape')
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('supports two-key sequences that expire', () => {
    const inbox = vi.fn()
    const calendar = vi.fn()
    setup([hotkey('g i', inbox), hotkey('g c', calendar)])
    press('g')
    press('i')
    expect(inbox).toHaveBeenCalledTimes(1)
    press('g')
    vi.advanceTimersByTime(1100)
    press('c')
    expect(calendar).not.toHaveBeenCalled()
    press('g')
    vi.advanceTimersByTime(500)
    press('c')
    expect(calendar).toHaveBeenCalledTimes(1)
  })

  it('lets a broken sequence start a new shortcut', () => {
    const j = vi.fn()
    setup([hotkey('g i', vi.fn()), hotkey('j', j)])
    press('g')
    press('j')
    expect(j).toHaveBeenCalledTimes(1)
  })

  it('matches the question mark and mod shortcuts', () => {
    const help = vi.fn()
    const search = vi.fn()
    setup([hotkey('?', help), hotkey('mod+k', search)])
    press('?', { shiftKey: true })
    press('k', { ctrlKey: true })
    press('k', { metaKey: true })
    expect(help).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('removes the listener on unmount', () => {
    const handler = vi.fn()
    setup([hotkey('j', handler)])
    wrapper.unmount()
    press('j')
    expect(handler).not.toHaveBeenCalled()
  })

  it('binds handlers to the shared catalogue by id', () => {
    const bound = bindShortcuts({ help: { handler: vi.fn() } })
    expect(bound).toHaveLength(1)
    expect(bound[0]!.keys).toBe(shortcuts.find(item => item.id === 'help')!.keys)
  })
})
