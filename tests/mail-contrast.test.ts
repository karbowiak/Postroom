// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installMailContrast } from '../server/lib/mail-render/contrast'

const controllers: ReturnType<typeof installMailContrast>[] = []
function theme(dark: boolean) {
  const root = document.documentElement.style
  root.setProperty('--postroom-canvas', dark ? '#121212' : '#ffffff')
  root.setProperty('--postroom-ink', dark ? '#eff0f1' : '#202124')
  root.setProperty('--postroom-link', dark ? '#93bbff' : '#1565c0')
  root.backgroundColor = dark ? '#121212' : '#ffffff'
}
function fixture(html: string, dark = true) {
  theme(dark)
  document.body.style.cssText = 'background:transparent;color:#000;font-size:16px'
  document.body.innerHTML = html
  const controller = installMailContrast(document)
  controllers.push(controller)
  controller.refresh()
  return controller
}
function textColor(id: string) {
  const value = getComputedStyle(document.getElementById(id)!).color
  // Happy DOM preserves hex spelling, while browsers serialize sRGB as rgb().
  if (!/^#[\da-f]{3}(?:[\da-f]{3})?$/i.test(value)) return value
  const hex = value.length === 4 ? [...value.slice(1)].map(char => char + char).join('') : value.slice(1)
  return `rgb(${[0, 2, 4].map(at => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`
}
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose()
  document.body.innerHTML = ''
  document.body.removeAttribute('style')
  document.documentElement.removeAttribute('style')
  document.querySelectorAll('style').forEach(style => style.remove())
  vi.restoreAllMocks()
})

describe('Sandboxed email contrast', () => {
  it('repairs the Patreon pattern of black text on a transparent dark canvas, including links', () => {
    fixture(
      '<table style="background:transparent"><tr><td><h1 id="title" style="color:#000;font-size:28px">Alpha &amp; Omega 5</h1><p id="chapter" style="color:#000!important">Chapter 5</p><a id="link" href="https://example.test" style="color:#000">View in app</a></td></tr></table>',
    )
    expect(textColor('title')).toBe('rgb(239, 240, 241)')
    expect(textColor('chapter')).toBe('rgb(239, 240, 241)')
    expect(textColor('link')).toBe('rgb(147, 187, 255)')
    expect(document.getElementById('link')!.getAttribute('href')).toBe('https://example.test')
    expect(document.getElementById('title')!.style.fontSize).toBe('28px')
  })

  it('keeps readable black text on nested white cards when its ancestor needs correction', () => {
    fixture(
      '<div id="outer" style="color:#000">Dark canvas text<div style="background:#fff"><p id="card">White card text</p></div><div style="background:linear-gradient(#000,#fff)"><p id="hero">Original hero text</p></div></div>',
    )
    expect(textColor('outer')).toBe('rgb(239, 240, 241)')
    expect(textColor('card')).toBe('rgb(0, 0, 0)')
    expect(textColor('hero')).toBe('rgb(0, 0, 0)')
    expect(document.getElementById('card')!.parentElement!.getAttribute('style')).toBe('background:#fff')
  })

  it('repairs light-on-light text without changing a readable branded colour', () => {
    fixture(
      '<p id="pale" style="color:#fff;background:#fff">Missing text</p><p id="brand" style="color:#552299;background:#fff">Brand</p>',
      false,
    )
    expect(textColor('pale')).toBe('rgb(32, 33, 36)')
    expect(textColor('brand')).toBe('rgb(85, 34, 153)')
    expect(document.getElementById('brand')!.style.getPropertyPriority('color')).toBe('')
  })

  it('accounts for nested alpha backgrounds and modern sRGB computed colours', () => {
    fixture(
      '<div style="background:rgba(255,255,255,0.95)"><p id="dark" style="color:#fff">Light card</p></div><p id="modern" style="color:color(srgb 0 0 0)">Modern colour</p>',
    )
    expect(textColor('dark')).toBe('rgb(0, 0, 0)')
    expect(textColor('modern')).toBe('rgb(239, 240, 241)')
  })

  it('restores original colours and their priority when switching between dark and light', () => {
    const controller = fixture('<p id="text" style="color:#000!important">Chapter</p>')
    expect(textColor('text')).toBe('rgb(239, 240, 241)')
    theme(false)
    controller.refresh()
    expect(textColor('text')).toBe('rgb(0, 0, 0)')
    expect(document.getElementById('text')!.style.getPropertyPriority('color')).toBe('important')
    theme(true)
    controller.refresh()
    expect(textColor('text')).toBe('rgb(239, 240, 241)')
    controller.dispose()
    expect(textColor('text')).toBe('rgb(0, 0, 0)')
  })

  it('does not reveal hidden preheaders or guess at text over photographs and gradients', () => {
    fixture(
      '<div style="display:none"><p id="hidden" style="color:#000">Hidden preview</p></div><p id="transparent" style="color:transparent">Invisible</p><p id="zero" style="color:#000;opacity:0">Hidden</p><p id="hero" style="background:linear-gradient(#000,#fff);color:#000">Hero</p>',
    )
    for (const id of ['hidden', 'transparent', 'zero', 'hero']) {
      expect(document.getElementById(id)!.style.getPropertyPriority('color')).toBe('')
    }
  })

  it('rechecks late stylesheets and coalesces repeated resource events into one pass', () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(document.defaultView!, 'requestAnimationFrame').mockImplementation(callback => {
      frames.push(callback)
      return frames.length
    })
    fixture('<p id="late" class="late" style="color:#eff0f1">Newsletter</p>')
    frames.splice(0).forEach(callback => callback(0))
    const style = document.createElement('style')
    style.textContent = '.late{color:#000!important}'
    document.head.append(style)
    for (let count = 0; count < 10; count++) style.dispatchEvent(new Event('load'))
    expect(frames).toHaveLength(1)
    frames[0]!(0)
    expect(textColor('late')).toBe('rgb(239, 240, 241)')
    expect(document.getElementById('late')!.style.getPropertyPriority('color')).toBe('important')
  })

  it('executes its serialized source without dependencies outside the sandbox', () => {
    theme(true)
    document.body.style.background = 'transparent'
    document.body.innerHTML = '<p id="text" style="color:#000">Message</p>'
    const run = new Function('document', `return (${installMailContrast.toString()})(document)`)
    const controller = run(document) as ReturnType<typeof installMailContrast>
    controllers.push(controller)
    controller.refresh()
    expect(textColor('text')).toBe('rgb(239, 240, 241)')
  })
})
