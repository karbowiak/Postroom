// The Postroom palette, ported from the Nuxt reference (app/assets/postroom.css, shared/schemes.ts).
// Neutrals carry a faint tint of the accent's hue. nsh themes read oklch() and color-mix() but not
// relative colors (`oklch(from …)`), so this module resolves the accent's hue and chroma itself.
import type { Theme } from 'nsh'

export type PaletteColor = 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'purple' | 'pink'

export interface PostroomColors {
  /** Light-mode accent. The reference default is emerald. */
  light: string
  /** Dark-mode accent. */
  dark: string
}

export const defaultAccent: PostroomColors = { light: '#047857', dark: '#55dfa4' }

// The light hues are dark enough for small text (WCAG AA, 4.5:1) on white and on their own 10–15%
// tints (tag pills, avatars): red, orange, amber and emerald run a step darker than the reference's.
export const palette: Record<'light' | 'dark', Record<PaletteColor, string>> = {
  light: { red: '#b91c1c', orange: '#9a3412', yellow: '#92400e', green: '#046c4e', cyan: '#0369a1', blue: '#1d4ed8', purple: '#6d28d9', pink: '#be185d' },
  dark: { red: '#f87171', orange: '#fb923c', yellow: '#fbbf24', green: '#34d399', cyan: '#38bdf8', blue: '#60a5fa', purple: '#a78bfa', pink: '#f472b6' },
}

/** A hex sRGB color as OKLCH: lightness 0–1, chroma, hue in degrees. */
export function hexToOklch(hex: string) {
  const value = hex.replace('#', '')
  const channel = (i: number) => {
    const c = parseInt(value.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = [channel(0), channel(2), channel(4)]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  const hue = (Math.atan2(B, A) * 180) / Math.PI
  return { l: L, c: Math.hypot(A, B), h: hue < 0 ? hue + 360 : hue }
}

/** OKLCH (lightness 0–1, chroma, hue in degrees) to clamped 8-bit sRGB channels [0..255]. */
export function oklchToRgb(l: number, c: number, h: number): [number, number, number] {
  const rad = (h * Math.PI) / 180
  const a = c * Math.cos(rad)
  const b = c * Math.sin(rad)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  const linear = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ]
  return linear.map(v => {
    const x = Math.min(1, Math.max(0, v))
    const encoded = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055
    return Math.round(encoded * 255)
  }) as [number, number, number]
}

/** OKLCH (lightness 0–1, chroma, hue in degrees) as an `rgba()` string for nsh inline styles. */
export function oklchToRgba(l: number, c: number, h: number, alpha = 1) {
  const [r, g, b] = oklchToRgb(l, c, h)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/** OKLCH (lightness 0–1, chroma, hue in degrees) as a `#rrggbb` hex string. */
export function oklchToHex(l: number, c: number, h: number) {
  return '#' + oklchToRgb(l, c, h).map(n => n.toString(16).padStart(2, '0')).join('')
}

const round = (n: number, digits = 4) => Number(n.toFixed(digits))

function tokens(accent: string, mode: 'light' | 'dark'): Record<string, string> {
  const { c, h } = hexToOklch(accent)
  const tint = (l: number, chroma: number) => `oklch(${l}% ${chroma} ${round(h, 2)})`
  const light = mode === 'light'
  const fill = tint(light ? 74 : 80, round(Math.min(c, light ? 0.16 : 0.15)))
  return {
    primary: accent,
    // Nuxt UI's text-inverted on solid primary buttons: white on the light accent, near black on the dark one.
    'primary-foreground': light ? '#ffffff' : '#18181b',
    'on-accent': tint(light ? 25 : 24, round(Math.min(c, 0.06))),
    'accent-fill': fill,
    background: light ? tint(96.8, 0.004) : tint(16.5, 0.007),
    'background-muted': light ? tint(95.3, 0.006) : tint(19, 0.008),
    card: light ? '#ffffff' : tint(21.5, 0.01),
    popover: light ? '#ffffff' : tint(21.5, 0.01),
    // Nuxt UI's zinc text over the Postroom neutrals.
    foreground: light ? '#3f3f46' : '#e4e4e7',
    'foreground-strong': light ? '#18181b' : '#ffffff',
    'card-foreground': light ? '#3f3f46' : '#e4e4e7',
    'muted-foreground': light ? tint(50, 0.015) : tint(74, 0.012),
    border: light ? tint(91.5, 0.006) : tint(29, 0.012),
    // The edge of a field, a checkbox or a switch's track: 3:1 against the card, as controls need.
    input: light ? tint(62, 0.012) : tint(55, 0.012),
    muted: light ? tint(95.8, 0.006) : tint(24.5, 0.01),
    hover: light ? tint(96.2, 0.008) : tint(25, 0.012),
    active: `color-mix(in oklab, var(--primary) ${light ? 14 : 22}%, var(--card))`,
    selected: `color-mix(in oklab, var(--primary) ${light ? 11 : 16}%, var(--card))`,
    'selected-ring': 'color-mix(in oklab, var(--primary) 34%, transparent)',
    ring: accent,
    accent: `color-mix(in oklab, var(--primary) ${light ? 11 : 16}%, var(--card))`,
    'accent-foreground': accent,
    sidebar: light ? tint(96.8, 0.004) : tint(16.5, 0.007),
    'toast-background': light ? tint(24, 0.012) : tint(32, 0.014),
    // A toast is dark in both modes: its icons take the light hues, 3:1 or more against it.
    'toast-accent': light ? fill : accent,
    'toast-info': palette.dark.blue,
    'toast-success': palette.dark.green,
    'toast-warning': palette.dark.yellow,
    'toast-error': palette.dark.red,
    destructive: palette[mode].red,
    ...Object.fromEntries(Object.entries(palette[mode]).map(([name, value]) => ['c-' + name, value])),
  }
}

/** The nsh theme for a pair of accents. `setTheme(postroomTheme(...))` applies another accent at run time. */
export function postroomTheme(accent: PostroomColors = defaultAccent): Theme {
  return { cssVars: { light: tokens(accent.light, 'light'), dark: tokens(accent.dark, 'dark') } }
}
