// Canonical mapping from domain tone / tag colors onto Postroom palette tokens.
import type { TagColor } from '../api/types'

export type PaletteName = 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'purple' | 'pink'
export type SettingsTone = 'emerald' | 'sky' | 'amber' | 'violet' | 'rose' | 'blue' | 'neutral'

/** Tag colors map onto the eight palette hues every scheme provides, as in the reference. */
export const tagPalette: Record<TagColor, PaletteName | null> = {
  emerald: 'green', lime: 'green', teal: 'cyan', sky: 'cyan', blue: 'blue', indigo: 'blue',
  violet: 'purple', fuchsia: 'pink', rose: 'pink', red: 'red', orange: 'orange', amber: 'yellow', neutral: null,
}

/** Semantic tone names (`emerald`, `sky`, `amber`, `violet`, `rose`, `blue`, `red`, `neutral`) to theme tokens (`c-*` / `muted-foreground`). */
export const toneToken: Record<SettingsTone, string> = {
  emerald: 'c-green', sky: 'c-cyan', amber: 'c-yellow', violet: 'c-purple', rose: 'c-pink', blue: 'c-blue', neutral: 'muted-foreground',
}

export const toneColor: Record<string, string> = {
  ...toneToken,
  red: 'c-red',
}

/** A tag or tone color's theme token: one of `c-<hue>`, or `muted-foreground` for neutral. */
export function tagTone(color: string) {
  const hue = tagPalette[color as TagColor]
  return hue ? `c-${hue}` : 'muted-foreground'
}
