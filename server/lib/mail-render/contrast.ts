/// <reference lib="dom" />

// Self-contained browser code. Only its exact hashed source runs in the opaque
// mail frame; it never reads the parent, sends messages, or loads resources.
export function installMailContrast(doc: Document = document) {
  const win = doc.defaultView!
  type Color = [number, number, number, number]
  type Original = { color: string; priority: string; fill: string; fillPriority: string }
  const originals = new Map<HTMLElement, Original>()
  const colors = new Map<string, Color | null>()
  let pending = 0
  let stopped = false
  let probe: HTMLElement | undefined
  const clamp = (value: number) => Math.max(0, Math.min(1, value))

  function parse(value: string): Color | null {
    value = value.trim().toLowerCase()
    if (value === 'transparent') return [0, 0, 0, 0]
    const hex = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.exec(value)
    if (hex) {
      const expanded = hex[1]!.length < 5 ? [...hex[1]!].map(char => char + char).join('') : hex[1]!
      return [0, 2, 4, 6].map((at, index) =>
        index === 3 && expanded.length === 6 ? 1 : parseInt(expanded.slice(at, at + 2), 16) / 255,
      ) as Color
    }
    const rgb = /^(rgba?|color)\((.*)\)$/.exec(value)
    if (!rgb) return null
    const srgb = rgb[1] === 'color'
    if (srgb && !rgb[2]!.startsWith('srgb ')) return null
    const parts = rgb[2]!
      .replace(/^srgb\s+/, '')
      .split(/[\s,/]+/)
      .filter(Boolean)
    if (parts.length < 3 || parts.length > 4) return null
    const channels = parts.map(
      (part, index) => parseFloat(part) / (part.endsWith('%') ? 100 : index < 3 && !srgb ? 255 : 1),
    )
    if (!channels.every(Number.isFinite)) return null
    return [clamp(channels[0]!), clamp(channels[1]!), clamp(channels[2]!), clamp(channels[3] ?? 1)]
  }
  function color(value: string): Color | null {
    if (!value.trim() || /^(?:initial|inherit|unset|revert(?:-layer)?|currentcolor)$/i.test(value.trim())) {
      return null
    }
    if (colors.has(value)) return colors.get(value)!
    let result = parse(value)
    // Let the browser convert modern CSS colour spaces to sRGB, without canvas
    // pixel reads (which can trigger privacy prompts in hardened browsers).
    if (!result && win.CSS?.supports('color', `color-mix(in srgb, ${value}, ${value})`) && doc.body) {
      if (!probe) {
        probe = doc.createElement('span')
        probe.style.setProperty('all', 'initial', 'important')
        probe.style.setProperty('display', 'none', 'important')
        doc.body.append(probe)
      }
      probe.style.removeProperty('color')
      probe.style.setProperty('color', `color-mix(in srgb, ${value}, ${value})`, 'important')
      result = parse(win.getComputedStyle(probe).color)
    }
    colors.set(value, result)
    return result
  }
  function blend(front: Color, back: Color): Color {
    return [
      front[0] * front[3] + back[0] * (1 - front[3]),
      front[1] * front[3] + back[1] * (1 - front[3]),
      front[2] * front[3] + back[2] * (1 - front[3]),
      1,
    ]
  }
  function luminance(rgb: Color) {
    const linear = rgb
      .slice(0, 3)
      .map(channel => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
  }
  function contrast(front: Color, back: Color) {
    const a = luminance(blend(front, back))
    const b = luminance(back)
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  }
  function restore() {
    for (const [element, saved] of originals) {
      for (const [property, value, priority] of [
        ['color', saved.color, saved.priority],
        ['-webkit-text-fill-color', saved.fill, saved.fillPriority],
      ]) {
        if (value) element.style.setProperty(property!, value!, priority)
        else element.style.removeProperty(property!)
      }
    }
    originals.clear()
  }
  function refresh() {
    if (stopped || !doc.body) return
    restore()
    const root = win.getComputedStyle(doc.documentElement)
    const canvas =
      color(root.getPropertyValue('--postroom-canvas')) ||
      color(root.backgroundColor) ||
      ([1, 1, 1, 1] as Color)
    const ink = color(root.getPropertyValue('--postroom-ink'))
    const link = color(root.getPropertyValue('--postroom-link'))
    type Surface = { background: Color; hidden: boolean; image: boolean; style: CSSStyleDeclaration }
    const surfaces = new Map<HTMLElement, Surface>()
    function surface(element: HTMLElement): Surface {
      const cached = surfaces.get(element)
      if (cached) return cached
      const parent = element.parentElement ? surface(element.parentElement) : null
      const style = win.getComputedStyle(element)
      const background = color(style.backgroundColor) || ([0, 0, 0, 0] as Color)
      const current = {
        background: blend(background, parent?.background || canvas),
        hidden:
          !!parent?.hidden ||
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          style.opacity === '0',
        // Avoid guessing at photo/gradient colours. An opaque child panel can
        // cover the image and once again has a measurable solid background.
        image:
          (!!style.backgroundImage &&
            !/^(?:none|initial|inherit|unset|revert(?:-layer)?)$/.test(style.backgroundImage)) ||
          (background[3] < 1 && !!parent?.image),
        style,
      }
      surfaces.set(element, current)
      return current
    }
    const elements = new Set<HTMLElement>()
    const walker = doc.createTreeWalker(doc.body, 4 /* SHOW_TEXT */)
    while (walker.nextNode()) {
      const node = walker.currentNode
      const parent = node.parentElement
      if (parent && node.textContent?.trim() && !['STYLE', 'SCRIPT'].includes(parent.tagName)) {
        elements.add(parent)
      }
    }
    const records: { element: HTMLElement; original: string; fill: string; replacement: string | null }[] = []
    const repaired = new Set<HTMLElement>()
    for (const element of elements) {
      const { style, background, hidden, image } = surface(element)
      const foreground = color(style.getPropertyValue('-webkit-text-fill-color')) || color(style.color)
      if (hidden || !foreground || foreground[3] === 0 || parseFloat(style.fontSize) === 0) continue
      const large =
        parseFloat(style.fontSize) >= 24 ||
        (parseFloat(style.fontSize) >= 18.667 &&
          (parseFloat(style.fontWeight) >= 700 || style.fontWeight === 'bold'))
      const minimum = large ? 3 : 4.5
      let replacement: Color | null = null
      if (!image && contrast(foreground, background) < minimum) {
        const preferred = element.closest('a') ? link || ink : ink
        const black: Color = [0, 0, 0, 1]
        const white: Color = [1, 1, 1, 1]
        replacement =
          preferred && contrast(preferred, background) >= minimum
            ? preferred
            : contrast(black, background) >= contrast(white, background)
              ? black
              : white
        repaired.add(element)
      }
      records.push({
        element,
        original: style.color,
        fill: style.getPropertyValue('-webkit-text-fill-color'),
        replacement: replacement
          ? `rgb(${replacement
              .slice(0, 3)
              .map(channel => Math.round(channel * 255))
              .join(', ')})`
          : null,
      })
    }
    // Read first, then write. Pin readable descendants when a repaired ancestor
    // would otherwise change their inherited colour on a different background.
    for (const record of records) {
      let ancestor = record.element.parentElement
      while (ancestor && !repaired.has(ancestor)) ancestor = ancestor.parentElement
      if (!record.replacement && !ancestor) continue
      const style = record.element.style
      originals.set(record.element, {
        color: style.getPropertyValue('color'),
        priority: style.getPropertyPriority('color'),
        fill: style.getPropertyValue('-webkit-text-fill-color'),
        fillPriority: style.getPropertyPriority('-webkit-text-fill-color'),
      })
      style.setProperty('color', record.replacement || record.original, 'important')
      style.setProperty(
        '-webkit-text-fill-color',
        record.replacement || record.fill || record.original,
        'important',
      )
    }
    probe?.remove()
    probe = undefined
  }
  function schedule() {
    if (!pending && !stopped) {
      pending = win.requestAnimationFrame(() => {
        pending = 0
        refresh()
      })
    }
  }
  const media = win.matchMedia('(prefers-color-scheme: dark)')
  media.addEventListener('change', schedule)
  // Resource load events stop at Document rather than propagating to Window.
  doc.addEventListener('load', schedule, true)
  win.addEventListener('load', schedule)
  win.addEventListener('resize', schedule)
  doc.addEventListener('DOMContentLoaded', schedule, { once: true })
  if (doc.readyState !== 'loading') schedule()
  return {
    refresh,
    dispose() {
      stopped = true
      win.cancelAnimationFrame(pending)
      media.removeEventListener('change', schedule)
      doc.removeEventListener('load', schedule, true)
      win.removeEventListener('load', schedule)
      win.removeEventListener('resize', schedule)
      doc.removeEventListener('DOMContentLoaded', schedule)
      restore()
      probe?.remove()
    },
  }
}
