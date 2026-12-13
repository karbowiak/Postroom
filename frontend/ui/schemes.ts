// Color schemes, ported from the Nuxt reference (shared/schemes.ts): published palettes reduced
// to a handful of seeds. `appearanceTheme` turns the chosen light and dark schemes and the accent
// into one nsh Theme for setTheme(), the way the reference's scheme stylesheet and
// postroom.css derive their tokens. Postroom's own schemes use ui/palette.ts unchanged.
import type { Theme } from 'nsh'
import { hexToOklch, oklchToHex, postroomTheme } from './palette'
import type { PaletteColor, PostroomColors } from './palette'
export type SchemeMode = 'dark' | 'light'

export type { PaletteColor }

export interface Scheme {
  id: string
  family: string
  name: string
  mode: SchemeMode
  source: string
  /** Page background behind the cards. */
  canvas: string
  /** Cards, menus and popovers. */
  surface: string
  /** Raised elements: hover, borders and controls are mixed from this. */
  overlay: string
  ink: string
  muted: string
  accent: string
  palette: Record<PaletteColor, string>
}

export interface SchemeFamily {
  id: string
  name: string
  description: string
  variants: Scheme[]
}

const sources = {
  catppuccin: 'https://catppuccin.com/palette/',
  tokyo: 'https://github.com/folke/tokyonight.nvim',
  nord: 'https://www.nordtheme.com/docs/colors-and-palettes',
  rose: 'https://rosepinetheme.com/palette/',
  gruvbox: 'https://github.com/morhetz/gruvbox',
  dracula: 'https://draculatheme.com/contribute',
  solarized: 'https://ethanschoonover.com/solarized/',
  everforest: 'https://github.com/sainnhe/everforest/blob/master/palette.md',
  github: 'https://primer.style/foundations/color',
  kanagawa: 'https://github.com/rebelot/kanagawa.nvim',
}

const families: SchemeFamily[] = [
  {
    id: 'postroom',
    name: 'Postroom',
    description: 'Calm neutrals with a faint tint of your accent.',
    // Postroom's own tokens live in main.css; these seeds only drive previews.
    variants: [
      {
        id: 'postroom-dark',
        family: 'postroom',
        name: 'Dark',
        mode: 'dark',
        source: '',
        canvas: '#0d1112',
        surface: '#151c1d',
        overlay: '#232c2e',
        ink: '#eef2f1',
        muted: '#a1adaf',
        accent: '#55dfa4',
        palette: {
          red: '#f87171',
          orange: '#fb923c',
          yellow: '#fbbf24',
          green: '#34d399',
          cyan: '#38bdf8',
          blue: '#60a5fa',
          purple: '#a78bfa',
          pink: '#f472b6',
        },
      },
      {
        id: 'postroom-light',
        family: 'postroom',
        name: 'Light',
        mode: 'light',
        source: '',
        canvas: '#f3f5f4',
        surface: '#ffffff',
        overlay: '#e1e7e4',
        ink: '#18211f',
        muted: '#5d6967',
        accent: '#047857',
        palette: {
          red: '#b91c1c',
          orange: '#9a3412',
          yellow: '#92400e',
          green: '#046c4e',
          cyan: '#0369a1',
          blue: '#1d4ed8',
          purple: '#6d28d9',
          pink: '#be185d',
        },
      },
    ],
  },
  {
    id: 'midnight',
    name: 'Midnight',
    description: 'True black for OLED screens, with crisp contrast.',
    variants: [
      {
        id: 'midnight',
        family: 'midnight',
        name: 'OLED',
        mode: 'dark',
        source: '',
        canvas: '#000000',
        surface: '#0b0b0c',
        overlay: '#26262a',
        ink: '#f5f5f7',
        muted: '#a1a1a8',
        accent: '#5eead4',
        palette: {
          red: '#ff6b6b',
          orange: '#ffa94d',
          yellow: '#ffd43b',
          green: '#69db7c',
          cyan: '#66d9e8',
          blue: '#74c0fc',
          purple: '#b197fc',
          pink: '#f783ac',
        },
      },
    ],
  },
  {
    id: 'catppuccin',
    name: 'Catppuccin',
    description: 'Soothing pastels with gentle, low-contrast surfaces.',
    variants: [
      {
        id: 'catppuccin-mocha',
        family: 'catppuccin',
        name: 'Mocha',
        mode: 'dark',
        source: sources.catppuccin,
        canvas: '#181825',
        surface: '#1e1e2e',
        overlay: '#313244',
        ink: '#cdd6f4',
        muted: '#a6adc8',
        accent: '#cba6f7',
        palette: {
          red: '#f38ba8',
          orange: '#fab387',
          yellow: '#f9e2af',
          green: '#a6e3a1',
          cyan: '#89dceb',
          blue: '#89b4fa',
          purple: '#cba6f7',
          pink: '#f5c2e7',
        },
      },
      {
        id: 'catppuccin-macchiato',
        family: 'catppuccin',
        name: 'Macchiato',
        mode: 'dark',
        source: sources.catppuccin,
        canvas: '#1e2030',
        surface: '#24273a',
        overlay: '#363a4f',
        ink: '#cad3f5',
        muted: '#a5adcb',
        accent: '#c6a0f6',
        palette: {
          red: '#ed8796',
          orange: '#f5a97f',
          yellow: '#eed49f',
          green: '#a6da95',
          cyan: '#91d7e3',
          blue: '#8aadf4',
          purple: '#c6a0f6',
          pink: '#f5bde6',
        },
      },
      {
        id: 'catppuccin-frappe',
        family: 'catppuccin',
        name: 'Frappé',
        mode: 'dark',
        source: sources.catppuccin,
        canvas: '#292c3c',
        surface: '#303446',
        overlay: '#414559',
        ink: '#c6d0f5',
        muted: '#a5adce',
        accent: '#ca9ee6',
        palette: {
          red: '#e78284',
          orange: '#ef9f76',
          yellow: '#e5c890',
          green: '#a6d189',
          cyan: '#99d1db',
          blue: '#8caaee',
          purple: '#ca9ee6',
          pink: '#f4b8e4',
        },
      },
      {
        id: 'catppuccin-latte',
        family: 'catppuccin',
        name: 'Latte',
        mode: 'light',
        source: sources.catppuccin,
        canvas: '#e6e9ef',
        surface: '#eff1f5',
        overlay: '#ccd0da',
        ink: '#4c4f69',
        muted: '#65687d', // WCAG: was #6c6f85 (4.06:1), lightness nudged to 4.51:1
        accent: '#8839ef',
        palette: {
          red: '#d20f39',
          orange: '#fe640b',
          yellow: '#df8e1d',
          green: '#40a02b',
          cyan: '#04a5e5',
          blue: '#1e66f5',
          purple: '#8839ef',
          pink: '#ea76cb',
        },
      },
    ],
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    description: 'Neon city lights over deep indigo.',
    variants: [
      {
        id: 'tokyo-night',
        family: 'tokyo-night',
        name: 'Night',
        mode: 'dark',
        source: sources.tokyo,
        canvas: '#16161e',
        surface: '#1a1b26',
        overlay: '#292e42',
        ink: '#c0caf5',
        muted: '#a9b1d6',
        accent: '#7aa2f7',
        palette: {
          red: '#f7768e',
          orange: '#ff9e64',
          yellow: '#e0af68',
          green: '#9ece6a',
          cyan: '#7dcfff',
          blue: '#7aa2f7',
          purple: '#bb9af7',
          pink: '#ff7eb6',
        },
      },
      {
        id: 'tokyo-storm',
        family: 'tokyo-night',
        name: 'Storm',
        mode: 'dark',
        source: sources.tokyo,
        canvas: '#1f2335',
        surface: '#24283b',
        overlay: '#3b4261',
        ink: '#c0caf5',
        muted: '#a9b1d6',
        accent: '#7aa2f7',
        palette: {
          red: '#f7768e',
          orange: '#ff9e64',
          yellow: '#e0af68',
          green: '#9ece6a',
          cyan: '#7dcfff',
          blue: '#7aa2f7',
          purple: '#bb9af7',
          pink: '#ff7eb6',
        },
      },
      {
        id: 'tokyo-moon',
        family: 'tokyo-night',
        name: 'Moon',
        mode: 'dark',
        source: sources.tokyo,
        canvas: '#1e2030',
        surface: '#222436',
        overlay: '#2f334d',
        ink: '#c8d3f5',
        muted: '#a9b8e8',
        accent: '#82aaff',
        palette: {
          red: '#ff757f',
          orange: '#ff966c',
          yellow: '#ffc777',
          green: '#c3e88d',
          cyan: '#86e1fc',
          blue: '#82aaff',
          purple: '#c099ff',
          pink: '#fca7ea',
        },
      },
      {
        id: 'tokyo-day',
        family: 'tokyo-night',
        name: 'Day',
        mode: 'light',
        source: sources.tokyo,
        canvas: '#d0d5e3',
        surface: '#e1e2e7',
        overlay: '#c4c8da',
        ink: '#3258af', // WCAG: was #3760bf (3.99:1), lightness nudged to 4.54:1
        muted: '#4a5993', // WCAG: was #6172b0 (3.15:1), lightness nudged to 4.55:1
        accent: '#2e7de9',
        palette: {
          red: '#f52a65',
          orange: '#b15c00',
          yellow: '#8c6c3e',
          green: '#587539',
          cyan: '#007197',
          blue: '#2e7de9',
          purple: '#9854f1',
          pink: '#d20065',
        },
      },
    ],
  },
  {
    id: 'nord',
    name: 'Nord',
    description: 'An arctic, north-bluish palette.',
    variants: [
      {
        id: 'nord-dark',
        family: 'nord',
        name: 'Polar Night',
        mode: 'dark',
        source: sources.nord,
        canvas: '#2e3440',
        surface: '#3b4252',
        overlay: '#4c566a',
        ink: '#eceff4',
        muted: '#d8dee9',
        accent: '#88c0d0',
        palette: {
          red: '#bf616a',
          orange: '#d08770',
          yellow: '#ebcb8b',
          green: '#a3be8c',
          cyan: '#8fbcbb',
          blue: '#81a1c1',
          purple: '#b48ead',
          pink: '#c895bf',
        },
      },
      {
        id: 'nord-light',
        family: 'nord',
        name: 'Snow Storm',
        mode: 'light',
        source: sources.nord,
        canvas: '#e5e9f0',
        surface: '#eceff4',
        overlay: '#d8dee9',
        ink: '#2e3440',
        muted: '#4c566a',
        accent: '#5e81ac',
        palette: {
          red: '#a3434d',
          orange: '#a85d43',
          yellow: '#8a6d1f',
          green: '#5d7a45',
          cyan: '#3b7a79',
          blue: '#5e81ac',
          purple: '#85667f',
          pink: '#9a5a8c',
        },
      },
    ],
  },
  {
    id: 'rose-pine',
    name: 'Rosé Pine',
    description: 'All natural pine, faux fur and a bit of soho vibes.',
    variants: [
      {
        id: 'rose-pine',
        family: 'rose-pine',
        name: 'Main',
        mode: 'dark',
        source: sources.rose,
        canvas: '#191724',
        surface: '#1f1d2e',
        overlay: '#26233a',
        ink: '#e0def4',
        muted: '#908caa',
        accent: '#ebbcba',
        palette: {
          red: '#eb6f92',
          orange: '#ea9a97',
          yellow: '#f6c177',
          green: '#9ccfd8',
          cyan: '#9ccfd8',
          blue: '#31748f',
          purple: '#c4a7e7',
          pink: '#ebbcba',
        },
      },
      {
        id: 'rose-pine-moon',
        family: 'rose-pine',
        name: 'Moon',
        mode: 'dark',
        source: sources.rose,
        canvas: '#232136',
        surface: '#2a273f',
        overlay: '#393552',
        ink: '#e0def4',
        muted: '#918dab', // WCAG: was #908caa (4.46:1), lightness nudged to 4.52:1
        accent: '#ea9a97',
        palette: {
          red: '#eb6f92',
          orange: '#ea9a97',
          yellow: '#f6c177',
          green: '#9ccfd8',
          cyan: '#9ccfd8',
          blue: '#3e8fb0',
          purple: '#c4a7e7',
          pink: '#ea9a97',
        },
      },
      {
        id: 'rose-pine-dawn',
        family: 'rose-pine',
        name: 'Dawn',
        mode: 'light',
        source: sources.rose,
        canvas: '#f2e9e1',
        surface: '#fffaf3',
        overlay: '#dfdad9',
        ink: '#575279',
        muted: '#6a6683', // WCAG: was #797593 (3.67:1), lightness nudged to 4.56:1
        accent: '#d47873', // WCAG: was #d7827e (2.74:1), lightness nudged to 3.00:1
        palette: {
          red: '#b4637a',
          orange: '#d7827e',
          yellow: '#ea9d34',
          green: '#56949f',
          cyan: '#56949f',
          blue: '#286983',
          purple: '#907aa9',
          pink: '#d7827e',
        },
      },
    ],
  },
  {
    id: 'gruvbox',
    name: 'Gruvbox',
    description: 'Retro groove with warm, earthy contrast.',
    variants: [
      {
        id: 'gruvbox-dark',
        family: 'gruvbox',
        name: 'Dark',
        mode: 'dark',
        source: sources.gruvbox,
        canvas: '#1d2021',
        surface: '#282828',
        overlay: '#3c3836',
        ink: '#ebdbb2',
        muted: '#bdae93',
        accent: '#fabd2f',
        palette: {
          red: '#fb4934',
          orange: '#fe8019',
          yellow: '#fabd2f',
          green: '#b8bb26',
          cyan: '#8ec07c',
          blue: '#83a598',
          purple: '#d3869b',
          pink: '#d3869b',
        },
      },
      {
        id: 'gruvbox-light',
        family: 'gruvbox',
        name: 'Light',
        mode: 'light',
        source: sources.gruvbox,
        canvas: '#f2e5bc',
        surface: '#fbf1c7',
        overlay: '#d5c4a1',
        ink: '#3c3836',
        muted: '#665c54',
        accent: '#af3a03',
        palette: {
          red: '#9d0006',
          orange: '#af3a03',
          yellow: '#b57614',
          green: '#79740e',
          cyan: '#427b58',
          blue: '#076678',
          purple: '#8f3f71',
          pink: '#8f3f71',
        },
      },
    ],
  },
  {
    id: 'dracula',
    name: 'Dracula',
    description: 'Dark, vivid and a little theatrical.',
    variants: [
      {
        id: 'dracula',
        family: 'dracula',
        name: 'Dracula',
        mode: 'dark',
        source: sources.dracula,
        canvas: '#21222c',
        surface: '#282a36',
        overlay: '#44475a',
        ink: '#f8f8f2',
        muted: '#a3abd1',
        accent: '#bd93f9',
        palette: {
          red: '#ff5555',
          orange: '#ffb86c',
          yellow: '#f1fa8c',
          green: '#50fa7b',
          cyan: '#8be9fd',
          blue: '#8aa0f2',
          purple: '#bd93f9',
          pink: '#ff79c6',
        },
      },
      {
        id: 'alucard',
        family: 'dracula',
        name: 'Alucard',
        mode: 'light',
        source: sources.dracula,
        canvas: '#f5f1de',
        surface: '#fffbeb',
        overlay: '#dedccf',
        ink: '#1f1f1f',
        muted: '#635d97',
        accent: '#644ac9',
        palette: {
          red: '#cb3a2a',
          orange: '#a34d14',
          yellow: '#846e15',
          green: '#14710a',
          cyan: '#036a96',
          blue: '#3a56b8',
          purple: '#644ac9',
          pink: '#a3144d',
        },
      },
    ],
  },
  {
    id: 'solarized',
    name: 'Solarized',
    description: 'Precision colors tuned for readability.',
    variants: [
      {
        id: 'solarized-dark',
        family: 'solarized',
        name: 'Dark',
        mode: 'dark',
        source: sources.solarized,
        canvas: '#002b36',
        surface: '#073642',
        overlay: '#0e4a59',
        ink: '#eee8d5',
        muted: '#93a1a1',
        accent: '#268bd2',
        palette: {
          red: '#dc322f',
          orange: '#cb4b16',
          yellow: '#b58900',
          green: '#859900',
          cyan: '#2aa198',
          blue: '#268bd2',
          purple: '#6c71c4',
          pink: '#d33682',
        },
      },
      {
        id: 'solarized-light',
        family: 'solarized',
        name: 'Light',
        mode: 'light',
        source: sources.solarized,
        canvas: '#eee8d5',
        surface: '#fdf6e3',
        overlay: '#ddd6c1',
        ink: '#073642',
        muted: '#566c73', // WCAG: was #586e75 (4.39:1), lightness nudged to 4.52:1
        accent: '#268bd2',
        palette: {
          red: '#dc322f',
          orange: '#cb4b16',
          yellow: '#b58900',
          green: '#859900',
          cyan: '#2aa198',
          blue: '#268bd2',
          purple: '#6c71c4',
          pink: '#d33682',
        },
      },
    ],
  },
  {
    id: 'everforest',
    name: 'Everforest',
    description: 'Green-based, warm and easy on the eyes.',
    variants: [
      {
        id: 'everforest-dark',
        family: 'everforest',
        name: 'Dark',
        mode: 'dark',
        source: sources.everforest,
        canvas: '#232a2e',
        surface: '#2d353b',
        overlay: '#3d484d',
        ink: '#d3c6aa',
        muted: '#9da9a0',
        accent: '#a7c080',
        palette: {
          red: '#e67e80',
          orange: '#e69875',
          yellow: '#dbbc7f',
          green: '#a7c080',
          cyan: '#83c092',
          blue: '#7fbbb3',
          purple: '#d699b6',
          pink: '#d699b6',
        },
      },
      {
        id: 'everforest-light',
        family: 'everforest',
        name: 'Light',
        mode: 'light',
        source: sources.everforest,
        canvas: '#efebd4',
        surface: '#fdf6e3',
        overlay: '#e0dcc7',
        ink: '#5c6a72',
        muted: '#606d5f', // WCAG: was #829181 (2.77:1), lightness nudged to 4.55:1
        accent: '#859801', // WCAG: was #8da101 (2.69:1), lightness nudged to 3.00:1
        palette: {
          red: '#f85552',
          orange: '#f57d26',
          yellow: '#dfa000',
          green: '#8da101',
          cyan: '#35a77c',
          blue: '#3a94c5',
          purple: '#df69ba',
          pink: '#df69ba',
        },
      },
    ],
  },
  {
    id: 'kanagawa',
    name: 'Kanagawa',
    description: 'Ink and paper, after Hokusai’s Great Wave.',
    variants: [
      {
        id: 'kanagawa-wave',
        family: 'kanagawa',
        name: 'Wave',
        mode: 'dark',
        source: sources.kanagawa,
        canvas: '#16161d',
        surface: '#1f1f28',
        overlay: '#363646',
        ink: '#dcd7ba',
        muted: '#a6a69c',
        accent: '#7e9cd8',
        palette: {
          red: '#ff5d62',
          orange: '#ffa066',
          yellow: '#e6c384',
          green: '#98bb6c',
          cyan: '#7aa89f',
          blue: '#7e9cd8',
          purple: '#957fb8',
          pink: '#d27e99',
        },
      },
      {
        id: 'kanagawa-lotus',
        family: 'kanagawa',
        name: 'Lotus',
        mode: 'light',
        source: sources.kanagawa,
        canvas: '#e7dba0',
        surface: '#f2ecbc',
        overlay: '#dcd5ac',
        ink: '#545464',
        muted: '#636055', // WCAG: was #716e61 (3.66:1), lightness nudged to 4.51:1
        accent: '#4d699b',
        palette: {
          red: '#c84053',
          orange: '#cc6d00',
          yellow: '#836f4a',
          green: '#6f894e',
          cyan: '#597b75',
          blue: '#4d699b',
          purple: '#624c83',
          pink: '#b35b79',
        },
      },
    ],
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Familiar, neutral and high contrast.',
    variants: [
      {
        id: 'github-dark',
        family: 'github',
        name: 'Dark',
        mode: 'dark',
        source: sources.github,
        canvas: '#010409',
        surface: '#0d1117',
        overlay: '#30363d',
        ink: '#e6edf3',
        muted: '#8d96a0',
        accent: '#4493f8',
        palette: {
          red: '#f85149',
          orange: '#db6d28',
          yellow: '#d29922',
          green: '#3fb950',
          cyan: '#39c5cf',
          blue: '#4493f8',
          purple: '#ab7df8',
          pink: '#db61a2',
        },
      },
      {
        id: 'github-light',
        family: 'github',
        name: 'Light',
        mode: 'light',
        source: sources.github,
        canvas: '#f6f8fa',
        surface: '#ffffff',
        overlay: '#d1d9e0',
        ink: '#1f2328',
        muted: '#59636e',
        accent: '#0969da',
        palette: {
          red: '#d1242f',
          orange: '#bc4c00',
          yellow: '#9a6700',
          green: '#1a7f37',
          cyan: '#1b7c83',
          blue: '#0969da',
          purple: '#8250df',
          pink: '#bf3989',
        },
      },
    ],
  },
]

export const schemeFamilies = families
export const schemes: Scheme[] = families.flatMap(family => family.variants)
const byId = new Map(schemes.map(scheme => [scheme.id, scheme]))

export const defaultSchemes = { dark: 'postroom-dark', light: 'postroom-light' } as const

export function findScheme(id: unknown): Scheme | undefined {
  return typeof id === 'string' ? byId.get(id) : undefined
}
/** A scheme for the requested mode: the given one if it matches, else its family's first variant, else Postroom. */
export function schemeFor(id: unknown, mode: SchemeMode): Scheme {
  const scheme = findScheme(id)
  if (scheme?.mode === mode) return scheme
  const sibling = schemes.find(item => item.family === scheme?.family && item.mode === mode)
  return sibling || byId.get(defaultSchemes[mode])!
}

/**
 * The accent for one mode from a source color: its hue, with lightness and chroma clamped as
 * postroom.css does for `[data-accent='source']` (52% light, 80% dark), so it reads on every scheme.
 */
export function accentFor(source: string, mode: SchemeMode) {
  const { c, h } = hexToOklch(source)
  return mode === 'light' ? oklchToHex(0.52, Math.min(c, 0.15), h) : oklchToHex(0.8, Math.min(c, 0.14), h)
}

const mix = (a: string, b: string, amount: number) => `color-mix(in oklab, ${a}, ${b} ${amount}%)`

/** A published scheme's tokens over the Postroom ones, following schemeDeclarations in the reference. */
function schemeTokens(scheme: Scheme, base: Record<string, string | number>, accent: string): Record<string, string | number> {
  if (scheme.family === 'postroom') return base
  const light = scheme.mode === 'light'
  return {
    ...base,
    primary: accent,
    ring: accent,
    'accent-foreground': accent,
    background: scheme.canvas,
    sidebar: scheme.canvas,
    'background-muted': mix(scheme.canvas, scheme.surface, 50),
    card: scheme.surface,
    popover: scheme.surface,
    border: mix(scheme.surface, scheme.overlay, 72),
    // A field's edge needs 3:1 against the surface: most of the way to the muted ink.
    input: mix(scheme.muted, scheme.surface, 35),
    muted: mix(scheme.surface, scheme.overlay, 36),
    hover: mix(scheme.surface, scheme.overlay, 46),
    'muted-foreground': scheme.muted,
    foreground: mix(scheme.ink, scheme.muted, 22),
    'card-foreground': mix(scheme.ink, scheme.muted, 22),
    'foreground-strong': scheme.ink,
    active: `color-mix(in oklab, ${accent} ${light ? 14 : 22}%, ${scheme.surface})`,
    selected: `color-mix(in oklab, ${accent} ${light ? 11 : 16}%, ${scheme.surface})`,
    accent: `color-mix(in oklab, ${accent} ${light ? 11 : 16}%, ${scheme.surface})`,
    'selected-ring': `color-mix(in oklab, ${accent} 34%, transparent)`,
    'primary-foreground': light ? '#ffffff' : scheme.canvas,
    destructive: scheme.palette.red,
    ...Object.fromEntries(Object.entries(scheme.palette).map(([name, value]) => ['c-' + name, value])),
  }
}

/**
 * The nsh theme for the chosen schemes and accent source (null: each scheme's own accent), with the
 * interface font's family (null: the system's) and the corner radius. setTheme() replaces the whole
 * theme, nsh.json's `font-sans` and `radius` included, so this carries them too.
 * `setTheme(appearanceTheme(...))` applies it; the default appearance gives `postroomTheme()`.
 */
export function appearanceTheme(lightId: string, darkId: string, source: string | null, shape: { font: string | null; radius: number }): Theme {
  const light = schemeFor(lightId, 'light')
  const dark = schemeFor(darkId, 'dark')
  const accents: PostroomColors = {
    light: source ? accentFor(source, 'light') : light.accent,
    dark: source ? accentFor(source, 'dark') : dark.accent,
  }
  const base = postroomTheme(accents).cssVars
  return {
    cssVars: {
      theme: { radius: `${shape.radius}px`, ...(shape.font ? { 'font-sans': shape.font } : {}) },
      light: schemeTokens(light, base.light ?? {}, accents.light),
      dark: schemeTokens(dark, base.dark ?? {}, accents.dark),
    },
  }
}
