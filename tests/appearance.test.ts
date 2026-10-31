import { describe, expect, it } from 'vitest'
import { accentColors, accentSource, defaultAppearance } from '../shared/appearance'
import { findScheme, schemeFamilies, schemeFor, schemeStylesheet, schemes } from '../shared/schemes'
import { appearanceSchema, parseStoredAppearance } from '../server/lib/appearance'

const hex = /^#[0-9a-f]{6}$/i

describe('Colour schemes', () => {
  it('provides valid, uniquely named palettes with both modes for every family but OLED', () => {
    expect(new Set(schemes.map(scheme => scheme.id)).size).toBe(schemes.length)
    for (const scheme of schemes) {
      for (const color of [
        scheme.canvas,
        scheme.surface,
        scheme.overlay,
        scheme.ink,
        scheme.muted,
        scheme.accent,
      ]) {
        expect(color).toMatch(hex)
      }
      for (const color of Object.values(scheme.palette)) expect(color).toMatch(hex)
    }
    for (const family of schemeFamilies.filter(family => family.id !== 'midnight')) {
      expect(new Set(family.variants.map(variant => variant.mode))).toEqual(new Set(['dark', 'light']))
    }
  })

  it('falls back to the family counterpart, then to Postroom', () => {
    expect(schemeFor('catppuccin-mocha', 'light').id).toBe('catppuccin-latte')
    expect(schemeFor('midnight', 'light').id).toBe('postroom-light')
    expect(schemeFor('no-such-scheme', 'dark').id).toBe('postroom-dark')
    expect(findScheme(42)).toBeUndefined()
  })

  it('renders scheme variables per mode and leaves Postroom to main.css', () => {
    expect(schemeStylesheet('postroom-dark', 'postroom-light')).toBe('')
    const css = schemeStylesheet('nord-dark', 'github-light')
    expect(css).toContain('html.dark { --scheme-accent: #88c0d0;')
    expect(css).toContain('html:not(.dark) { --scheme-accent: #0969da;')
    expect(css).toContain('--c-green: #a3be8c')
    expect(css).toContain('--ui-error: #d1242f')
    expect(schemeStylesheet('tokyo-night', 'postroom-light')).not.toContain('html:not(.dark)')
  })
})

describe('Appearance preferences', () => {
  it('resolves the accent source for presets, custom colours and the scheme accent', () => {
    expect(accentSource(defaultAppearance)).toBeNull()
    expect(accentSource({ ...defaultAppearance, accent: 'violet' })).toBe(accentColors.violet)
    expect(accentSource({ ...defaultAppearance, accent: 'custom', accentCustom: '#123456' })).toBe('#123456')
  })

  it('rejects schemes in the wrong mode and custom accents without a colour', () => {
    expect(appearanceSchema.safeParse({ ...defaultAppearance, schemeDark: 'catppuccin-latte' }).success).toBe(
      false,
    )
    expect(appearanceSchema.safeParse({ ...defaultAppearance, accent: 'custom' }).success).toBe(false)
    expect(
      appearanceSchema.safeParse({ ...defaultAppearance, accent: 'custom', accentCustom: 'red' }).success,
    ).toBe(false)
    expect(appearanceSchema.parse({ ...defaultAppearance, schemeDark: 'dracula' }).schemeDark).toBe('dracula')
  })

  it('upgrades earlier saves and ignores unreadable ones', () => {
    const earlier = JSON.stringify({
      accent: 'violet',
      glow: false,
      density: 'compact',
      readingFont: 'serif',
    })
    expect(parseStoredAppearance(earlier)).toMatchObject({
      accent: 'violet',
      glow: 0,
      density: 'compact',
      readingFont: 'literata',
      schemeDark: 'postroom-dark',
    })
    expect(parseStoredAppearance(JSON.stringify({ glow: true })).glow).toBe(defaultAppearance.glow)
    expect(parseStoredAppearance('not json')).toEqual(defaultAppearance)
  })
})
