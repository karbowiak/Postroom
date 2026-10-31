import { describe, expect, it } from 'vitest'
import { schemes } from '../shared/schemes'

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map(at => {
    const channel = parseInt(hex.slice(at, at + 2), 16) / 255
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

describe('Scheme contrast (WCAG 2.x)', () => {
  const rows = schemes.flatMap(scheme => [
    { scheme, name: 'ink/surface', fg: scheme.ink, bg: scheme.surface, min: 4.5 },
    { scheme, name: 'ink/canvas', fg: scheme.ink, bg: scheme.canvas, min: 4.5 },
    { scheme, name: 'muted/surface', fg: scheme.muted, bg: scheme.surface, min: 4.5 },
    { scheme, name: 'muted/canvas', fg: scheme.muted, bg: scheme.canvas, min: 4.5 },
    { scheme, name: 'accent/surface', fg: scheme.accent, bg: scheme.surface, min: 3 },
  ])
  it.each(rows.map(row => [`${row.scheme.id} ${row.name}`, row] as const))('%s', (_label, row) => {
    expect(contrast(row.fg, row.bg)).toBeGreaterThanOrEqual(row.min)
  })
})
