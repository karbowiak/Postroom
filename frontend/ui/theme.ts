// Layout scale and token accessors. Colors live in nsh.json "theme" (generated from ui/palette.ts)
// and are best used as classes (`bg-card`, `text-muted-foreground`). `color` is for props that take
// a value, such as an icon's tint. The scale follows the reference (app/assets/postroom.css).
import { colorScheme, computed, platform, token, windowSize } from 'nsh'
import type { Tokens } from 'nsh'
import { tagPalette, tagTone } from '../data/tones'
import type { PaletteName } from '../data/tones'
import { personHash } from '../data/people'
import { look, motionReduced } from './look'

export { tagPalette, tagTone }
export type { PaletteName }

/** A theme token's value by name, for a tone held as data (`'c-green'`). */
export const tokenColor = (name: string) => token(name as keyof Tokens) as string

export const color = {
  get ink() { return token('foreground') },
  get strong() { return token('foreground-strong') },
  get muted() { return token('muted-foreground') },
  get accent() { return token('primary') },
  get line() { return token('border') },
}

/**
 * The accent glow behind the interface (the reference's aurora): washes from the top-left and
 * bottom-right corners. Background glow (Appearance) sets its strength; 60, the default, is the
 * sign-in screen's, and 0 turns it off.
 */
export function glowImage(glow = look().glow) {
  if (glow <= 0) return undefined
  const primary = token('primary')
  const strength = (colorScheme() === 'dark' ? 16 : 12) * glow / 60
  return `radial-gradient(ellipse at 0% 0%, color-mix(in oklab, ${primary} ${strength.toFixed(1)}%, transparent), transparent 60%), `
    + `radial-gradient(ellipse at 100% 100%, color-mix(in oklab, ${primary} ${Math.max(0, strength - 4 * glow / 60).toFixed(1)}%, transparent), transparent 60%)`
}

/**
 * Depth, by how far a thing sits above the page. Light mode casts soft two-layer shadows; dark mode,
 * where shadows barely read, lights the top edge and casts a deep, soft shadow instead.
 * - `surface`: panes and page cards
 * - `raised`: cards inside a surface (message and agenda cards); `lift` adds a hover rise
 * - `floating`: popovers, dialogs, toasts and the floating Compose button
 * With Flat depth (Appearance) there are none; with Reduce motion `lift` does not rise.
 */
export const elevation = {
  surface: () => look().depth === 'flat' ? '' : colorScheme() === 'dark'
    ? 'bg-linear-to-b from-white/[0.025] to-white/0 shadow-[inset_0_1px_0_rgb(255_255_255/0.05),0_18px_40px_-20px_rgb(0_0_0/0.9)]'
    : 'shadow-[0_1px_2px_rgb(0_0_0/0.04),0_10px_30px_-16px_rgb(0_0_0/0.2)]',
  raised: () => look().depth === 'flat' ? '' : colorScheme() === 'dark'
    ? 'shadow-[inset_0_1px_0_rgb(255_255_255/0.045),0_6px_16px_-10px_rgb(0_0_0/0.8)]'
    : 'shadow-[0_1px_2px_rgb(0_0_0/0.05),0_4px_12px_-8px_rgb(0_0_0/0.18)]',
  lift: () => motionReduced() ? '' : 'transition-transform duration-150 hover:-translate-y-px motion-reduce:transition-none motion-reduce:transform-none',
  floating: () => look().depth === 'flat' ? '' : colorScheme() === 'dark'
    ? 'shadow-[inset_0_1px_0_rgb(255_255_255/0.06),0_24px_60px_-18px_rgb(0_0_0),0_6px_18px_-8px_rgb(0_0_0/0.8)]'
    : 'shadow-[0_2px_6px_rgb(0_0_0/0.06),0_24px_60px_-20px_rgb(0_0_0/0.32)]',
}

/**
 * The page behind a dialog, a sheet or the drawer: darkened, and blurred where the host draws
 * backdrop filters (macOS, iOS, Windows, the web, Android 12 and later; Linux keeps the darkening
 * alone). The blur is drawn again whenever the page behind changes, so its radius stays small.
 * Sheets and the drawer, on phones, darken a little more. Give the view `scrim.style` too: on macOS
 * and iOS an unmasked blur is the system's frosted material, which hides the page behind; a mask
 * that keeps all of it makes the blur plain, at the class's radius, as elsewhere.
 */
export const scrim = {
  dialog: 'bg-black/40 backdrop-blur-sm',
  sheet: 'bg-black/50 backdrop-blur-sm',
  style: platform.os === 'macos' || platform.os === 'ios' ? { maskImage: 'linear-gradient(black, black)' } : undefined,
}

/**
 * The keyboard focus ring of everything that takes presses: a 2pt outline in the ring color, drawn
 * outside the border so nothing moves. It shows only while the keyboard moved the focus there
 * (`focus-visible:`). `focusRingInset` draws it inside, for rows that run to a clipping edge.
 */
export const focusRing = 'focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-1'
export const focusRingInset = 'focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2'

/** Reference breakpoints: phones below 700pt show one pane; from 1180pt the mailbox sidebar shows. */
export const phoneWidth = 700
export const desktopWidth = 1180
/** From here up to the desktop width Mail shows the folder rail. */
export const railWidth = 760
export const isPhone = computed(() => windowSize().width < phoneWidth)
export const isDesktop = computed(() => windowSize().width >= desktopWidth)
export const hasRail = computed(() => windowSize().width >= railWidth)

export const layout = { sidebarWidth: 236, listWidth: 360, paneGap: 12, touchTarget: 44 } as const

const avatarHues: PaletteName[] = ['green', 'cyan', 'blue', 'purple', 'pink', 'orange', 'yellow', 'red']

/** A stable palette hue for a person, so the same sender keeps the same avatar color. */
export const personHue = (key: string): PaletteName => avatarHues[personHash(key) % avatarHues.length]!
