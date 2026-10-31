// Appearance options shared by the server (validation) and the app (settings UI and <html> attributes).
// Plain data only: zod stays on the server.
import { defaultSchemes } from './schemes'

/**
 * Accent presets. CSS keeps their hue and clamps lightness and chroma per mode, so every
 * preset (and any custom colour) stays readable on every scheme.
 */
export const accentColors = {
  emerald: '#10b981',
  teal: '#14b8a6',
  cyan: '#06b6d4',
  sky: '#0ea5e9',
  blue: '#3b82f6',
  indigo: '#6366f1',
  violet: '#8b5cf6',
  fuchsia: '#d946ef',
  pink: '#ec4899',
  rose: '#f43f5e',
  orange: '#f97316',
  amber: '#f59e0b',
} as const
export type AccentPreset = keyof typeof accentColors
/** `scheme` uses the colour scheme's own accent exactly; `custom` uses `accentCustom`. */
export type Accent = AccentPreset | 'scheme' | 'custom'

/** Interface typefaces. Each option previews itself in the settings. */
export const interfaceFonts = {
  'public-sans': {
    label: 'Public Sans',
    note: 'Neutral and clear',
    stack: "'Public Sans', system-ui, sans-serif",
  },
  inter: { label: 'Inter', note: 'Crisp at small sizes', stack: "'Inter Variable', system-ui, sans-serif" },
  geist: { label: 'Geist', note: 'Modern and precise', stack: "'Geist Variable', system-ui, sans-serif" },
  atkinson: {
    label: 'Atkinson',
    note: 'Designed for legibility',
    stack: "'Atkinson Hyperlegible Next Variable', system-ui, sans-serif",
  },
  'ibm-plex': {
    label: 'IBM Plex Sans',
    note: 'Engineered and technical',
    stack: "'IBM Plex Sans Variable', system-ui, sans-serif",
  },
  manrope: {
    label: 'Manrope',
    note: 'Geometric and modern',
    stack: "'Manrope Variable', system-ui, sans-serif",
  },
  nunito: { label: 'Nunito', note: 'Soft and rounded', stack: "'Nunito Variable', system-ui, sans-serif" },
  system: {
    label: 'System',
    note: "Your device's own font",
    stack: "system-ui, -apple-system, 'Segoe UI', roboto, sans-serif",
  },
} as const

/** Typefaces for reading message bodies, notes and event descriptions. */
export const readingFonts = {
  interface: { label: 'Interface', note: 'Same as the interface', stack: 'var(--font-sans)' },
  literata: {
    label: 'Literata',
    note: 'Bookish serif for long reads',
    stack: "'Literata Variable', georgia, serif",
  },
  'source-serif': {
    label: 'Source Serif',
    note: 'Calm, classic serif',
    stack: "'Source Serif 4 Variable', georgia, serif",
  },
  newsreader: {
    label: 'Newsreader',
    note: 'Editorial serif for screens',
    stack: "'Newsreader Variable', georgia, serif",
  },
  atkinson: {
    label: 'Atkinson',
    note: 'Clear letterforms, easy on the eyes',
    stack: "'Atkinson Hyperlegible Next Variable', system-ui, sans-serif",
  },
  mono: {
    label: 'JetBrains Mono',
    note: 'Monospaced, like plain text',
    stack: "'JetBrains Mono Variable', ui-monospace, monospace",
  },
} as const

export const interfaceScales = { small: 0.92, default: 1, large: 1.08, larger: 1.16 } as const

export const appearanceOptions = {
  scale: ['small', 'default', 'large', 'larger'],
  density: ['comfortable', 'compact'],
  corners: ['rounded', 'soft', 'square'],
  font: Object.keys(interfaceFonts) as [keyof typeof interfaceFonts, ...(keyof typeof interfaceFonts)[]],
  readingFont: Object.keys(readingFonts) as [keyof typeof readingFonts, ...(keyof typeof readingFonts)[]],
  depth: ['elevated', 'flat'],
  motion: ['full', 'reduced'],
} as const
export const readingSizeRange = { min: 13, max: 20 } as const

export type Appearance = {
  schemeDark: string
  schemeLight: string
  accent: Accent
  accentCustom: string | null
  scale: (typeof appearanceOptions.scale)[number]
  readingSize: number
  readingFont: (typeof appearanceOptions.readingFont)[number]
  density: (typeof appearanceOptions.density)[number]
  corners: (typeof appearanceOptions.corners)[number]
  font: (typeof appearanceOptions.font)[number]
  depth: (typeof appearanceOptions.depth)[number]
  /** Background glow strength, 0 (off) to 100. */
  glow: number
  motion: (typeof appearanceOptions.motion)[number]
}

export const defaultAppearance: Appearance = {
  schemeDark: defaultSchemes.dark,
  schemeLight: defaultSchemes.light,
  accent: 'scheme',
  accentCustom: null,
  scale: 'default',
  readingSize: 15,
  readingFont: 'interface',
  density: 'comfortable',
  corners: 'rounded',
  font: 'public-sans',
  depth: 'elevated',
  glow: 60,
  motion: 'full',
}

/** The colour accent tokens are derived from, or null to use the scheme's own accent. */
export function accentSource(appearance: Appearance): string | null {
  if (appearance.accent === 'scheme') return null
  if (appearance.accent === 'custom') return appearance.accentCustom
  return accentColors[appearance.accent]
}
