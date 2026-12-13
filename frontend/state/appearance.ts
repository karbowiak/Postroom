// Appearance, the reference's useAppearance and appearance store (app/composables/useAppearance.ts,
// shared/appearance.ts). The choices are saved to the account with GET and PATCH
// /api/configuration/appearance; edits apply at once and save in the background, newest value only.
// The color mode (system, light or dark) is per device in the reference too, so it stays in nsh Storage.
import { cleanup, computed, effect, setColorScheme, setTheme, signal, Storage, untracked } from 'nsh'
import type { Schemas } from '../api/client'
import { interfaceFamilies } from '../ui/fonts'
import { look } from '../ui/look'
import { radiusSteps } from '../ui/lookSteps'
import { appearanceTheme, defaultSchemes } from '../ui/schemes'
import type { WorkspaceCore } from './core'

export const accentColors = {
  emerald: '#10b981', teal: '#14b8a6', cyan: '#06b6d4', sky: '#0ea5e9', blue: '#3b82f6', indigo: '#6366f1',
  violet: '#8b5cf6', fuchsia: '#d946ef', pink: '#ec4899', rose: '#f43f5e', orange: '#f97316', amber: '#f59e0b',
} as const
export type AccentPreset = keyof typeof accentColors
/** `scheme` uses the color scheme's own accent exactly; `custom` uses `accentCustom`. */
export type Accent = AccentPreset | 'scheme' | 'custom'

export const interfaceFonts = {
  'public-sans': { label: 'Public Sans', note: 'Neutral and clear' },
  inter: { label: 'Inter', note: 'Crisp at small sizes' },
  geist: { label: 'Geist', note: 'Modern and precise' },
  atkinson: { label: 'Atkinson', note: 'Designed for legibility' },
  'ibm-plex': { label: 'IBM Plex Sans', note: 'Engineered and technical' },
  manrope: { label: 'Manrope', note: 'Geometric and modern' },
  nunito: { label: 'Nunito', note: 'Soft and rounded' },
  system: { label: 'System', note: "Your device's own font" },
} as const

export const readingFonts = {
  interface: { label: 'Interface', note: 'Same as the interface' },
  literata: { label: 'Literata', note: 'Bookish serif for long reads' },
  'source-serif': { label: 'Source Serif', note: 'Calm, classic serif' },
  newsreader: { label: 'Newsreader', note: 'Editorial serif for screens' },
  atkinson: { label: 'Atkinson', note: 'Clear letterforms, easy on the eyes' },
  mono: { label: 'JetBrains Mono', note: 'Monospaced, like plain text' },
} as const

export const readingSizeRange = { min: 13, max: 20 } as const

/** The account's appearance, as the contract stores it. */
export type Appearance = Schemas['Appearance']

export type ColorMode = 'system' | 'light' | 'dark'

export const defaultAppearance: Appearance = {
  schemeDark: defaultSchemes.dark, schemeLight: defaultSchemes.light, accent: 'scheme', accentCustom: null,
  scale: 'default', readingSize: 15, readingFont: 'interface', density: 'comfortable', corners: 'rounded',
  font: 'public-sans', depth: 'elevated', glow: 60, motion: 'full',
}

/** The color accent tokens are derived from, or null to use the scheme's own accent. */
export function accentSource(appearance: Appearance): string | null {
  if (appearance.accent === 'scheme') return null
  if (appearance.accent === 'custom') return appearance.accentCustom
  return accentColors[appearance.accent]
}

export const appearanceStorageKey = 'postroom.appearance'
/** The query key of the saved appearance. */
export const appearanceKey = ['configuration', 'appearance'] as const

/** Reads the device's saved color mode from Storage, or `null` if unset/unreadable. */
export async function loadDeviceColorMode(): Promise<ColorMode | null> {
  try {
    const saved = await Storage.getItem(appearanceStorageKey)
    if (!saved) return null
    const value = JSON.parse(saved) as { mode?: string }
    return value.mode === 'light' || value.mode === 'dark' || value.mode === 'system' ? value.mode : null
  } catch {
    return null
  }
}

/** Saves the device's color mode to Storage without letting Storage errors bubble. */
export async function saveDeviceColorMode(mode: ColorMode) {
  try {
    await Storage.setItem(appearanceStorageKey, JSON.stringify({ mode }))
  } catch {
    // The mode still applies for this run.
  }
}

export function createAppearanceState(core: WorkspaceCore) {
  const { api, queries, toasts } = core
  const query = queries.query(() => appearanceKey, () => api.get('/api/configuration/appearance'))
  /** An edit that has not been saved yet; it wins over the server's copy until the save lands. */
  const pending = signal<Appearance | null>(null)
  const appearance = computed<Appearance>(() => ({ ...defaultAppearance, ...(pending() ?? query.data()) }))
  const mode = signal<ColorMode>('system')
  const state = signal<'idle' | 'saving' | 'saved' | 'error'>('idle')
  let touchedMode = false

  // The color mode chosen on this device in an earlier run.
  void loadDeviceColorMode().then(saved => {
    if (saved && !touchedMode) mode.set(saved)
  })

  let themed = false
  effect(() => {
    const value = appearance()
    const source = accentSource(value)
    const plain = !source && value.schemeLight === defaultSchemes.light && value.schemeDark === defaultSchemes.dark
      && value.font === defaultAppearance.font && value.corners === defaultAppearance.corners
    untracked(() => {
      if (plain && !themed) return
      // The build's theme (nsh.json) is the default appearance; anything else is set at run time.
      setTheme(plain ? null : appearanceTheme(value.schemeLight, value.schemeDark, source,
        { font: interfaceFamilies[value.font], radius: radiusSteps.card[value.corners] }))
      themed = !plain
    })
  })
  // Size, density, depth, corners, motion, glow and reading text, for the interface to draw with.
  effect(() => {
    const { scale, density, depth, corners, motion, glow, readingFont, readingSize } = appearance()
    look.set({ scale, density, depth, corners, motion, glow, readingFont, readingSize })
  })
  let moded = false
  effect(() => {
    const value = mode()
    untracked(() => {
      if (value === 'system' && !moded) return
      setColorScheme(value)
      moded = true
    })
  })

  // One save at a time, after a short pause, and only the newest value (the reference's latest queue).
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => clearTimeout(timer))
  let running = false
  let queued: Appearance | null = null
  async function flush() {
    timer = undefined
    if (running || !queued) return
    const value = queued
    queued = null
    running = true
    try {
      const settings = await api.patch('/api/configuration/appearance', { body: value })
      if (!queued) {
        queries.setData<Appearance>(appearanceKey, () => settings)
        pending.set(null)
        state.set('saved')
      }
    } catch {
      if (!queued) {
        pending.set(null)
        state.set('error')
      }
      toasts.notify({ title: 'Could not save appearance', tone: 'error' })
    } finally {
      running = false
      if (queued) void flush()
    }
  }
  function push(next: Appearance) {
    pending.set(next)
    state.set('saving')
    queued = next
    clearTimeout(timer)
    timer = setTimeout(() => void flush(), 350)
  }

  return {
    appearance, mode, state, query,
    /** Apply changes at once and save them to the account. */
    update(changes: Partial<Appearance>) {
      push({ ...appearance(), ...changes })
    },
    /** The color mode is kept on this device. */
    setMode(next: ColorMode) {
      touchedMode = true
      mode.set(next)
      void saveDeviceColorMode(next)
    },
    reset() {
      push({ ...defaultAppearance })
    },
  }
}

export type AppearanceState = ReturnType<typeof createAppearanceState>
