import { z } from 'zod'
import {
  accentColors,
  appearanceOptions,
  defaultAppearance,
  readingSizeRange,
  type AccentPreset,
  type Appearance,
} from '../../shared/appearance'
import { findScheme } from '../../shared/schemes'
import { db } from './db'
import { publishEvent } from './events'

const presets = Object.keys(accentColors) as [AccentPreset, ...AccentPreset[]]
const schemeId = (mode: 'dark' | 'light') =>
  z.string().refine(id => findScheme(id)?.mode === mode, `Choose a ${mode} colour scheme.`)

export const appearanceSchema = z
  .object({
    schemeDark: schemeId('dark').default(defaultAppearance.schemeDark),
    schemeLight: schemeId('light').default(defaultAppearance.schemeLight),
    accent: z.enum([...presets, 'scheme', 'custom']).default(defaultAppearance.accent),
    accentCustom: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i, 'Use a six-digit hex colour.')
      .nullable()
      .default(null),
    scale: z.enum(appearanceOptions.scale).default(defaultAppearance.scale),
    readingSize: z
      .number()
      .int()
      .min(readingSizeRange.min)
      .max(readingSizeRange.max)
      .default(defaultAppearance.readingSize),
    readingFont: z.enum(appearanceOptions.readingFont).default(defaultAppearance.readingFont),
    density: z.enum(appearanceOptions.density).default(defaultAppearance.density),
    corners: z.enum(appearanceOptions.corners).default(defaultAppearance.corners),
    font: z.enum(appearanceOptions.font).default(defaultAppearance.font),
    depth: z.enum(appearanceOptions.depth).default(defaultAppearance.depth),
    glow: z.number().int().min(0).max(100).default(defaultAppearance.glow),
    motion: z.enum(appearanceOptions.motion).default(defaultAppearance.motion),
  })
  .refine(value => value.accent !== 'custom' || value.accentCustom, {
    message: 'Pick a custom accent colour.',
    path: ['accentCustom'],
  }) satisfies z.ZodType<Appearance>

/**
 * Reads a stored appearance. Earlier saves kept the glow as a boolean (now a strength) and
 * may predate newer fields; anything unreadable falls back to defaults.
 */
export function parseStoredAppearance(raw: string): Appearance {
  try {
    const stored = JSON.parse(raw) as Record<string, unknown>
    if (typeof stored.glow === 'boolean') stored.glow = stored.glow ? defaultAppearance.glow : 0
    // Reading fonts were once generic families.
    const readingFont = { sans: 'interface', serif: 'literata', mono: 'mono' }[String(stored.readingFont)]
    if (readingFont) stored.readingFont = readingFont
    const parsed = appearanceSchema.safeParse(stored)
    return parsed.success ? parsed.data : defaultAppearance
  } catch {
    return defaultAppearance
  }
}

/** The account's interface preferences. */
export function appearanceSettings(): Appearance {
  const row = db().prepare("SELECT value FROM app_settings WHERE key='ui.appearance'").get() as
    { value: string } | undefined
  return row ? parseStoredAppearance(row.value) : defaultAppearance
}

export function saveAppearance(input: Appearance) {
  const settings = appearanceSchema.parse(input)
  db()
    .prepare(
      `INSERT INTO app_settings(key,value,updated_at) VALUES('ui.appearance',?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    )
    .run(JSON.stringify(settings), Date.now())
  publishEvent('settings', { section: 'appearance' })
  return settings
}
