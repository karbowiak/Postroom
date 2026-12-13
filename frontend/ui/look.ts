// The appearance the interface draws with: interface size, density, depth, corners, motion, glow and
// reading text. state/appearance.ts sets it from the account's settings. It is module-level, like the
// color scheme, so shared components read it without the workspace.
//
// Sizes and radii are fixed Tailwind steps, so `lookClass` rewrites a class list for the choices:
// `text-small` becomes `text-small-lg` at the Large size, `rounded-card` becomes `rounded-card-soft`
// with Soft corners (ui/lookSteps.ts). With Reduce motion it drops animations and transitions and
// applies the `motion-reduce:` variants; with Flat depth it drops shadows. `Text` (ui/text.tsx) runs
// every text's classes through it; a view's classes that name any of these go through it too.
import { signal } from 'nsh'
import type { Schemas } from '../api/client'
import { interfaceScales, radiusSteps, textSteps } from './lookSteps'

type Appearance = Schemas['Appearance']
export type Look = Pick<Appearance, 'scale' | 'density' | 'depth' | 'corners' | 'motion' | 'glow' | 'readingFont' | 'readingSize'>

export const defaultLook: Look = {
  scale: 'default', density: 'comfortable', depth: 'elevated', corners: 'rounded', motion: 'full',
  glow: 60, readingFont: 'interface', readingSize: 15,
}

/** The look in force; a write with the same choices changes nothing. */
export const look = signal<Look>(defaultLook, { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) })

/** Whether the account asked for reduced motion. The system's setting applies on its own (`motion-reduce:`). */
export const motionReduced = () => look().motion === 'reduced'

/** Whether rows and cells are compact. */
export const compact = () => look().density === 'compact'

/** A type step's font size at the interface size, in points (`body` is `text-body`'s). */
export function textSize(step: keyof typeof textSteps): number {
  const size = textSteps[step][0]
  const factor = interfaceScales[look().scale]?.factor ?? 1
  return Math.round(size * factor * 2) / 2
}

const sizes = new Set<string>(Object.keys(textSteps))
const radii = new Set<string>(Object.keys(radiusSteps))
const variantsAndBase = /^((?:[a-z0-9-]+:)*)(.*)$/
const moving = /^(?:animate-(?!none$)|transition(?:-|$)(?!none$)|duration-|ease-|delay-)/
const sized = /^text-([a-z]+)$/
const rounded = /^rounded(?:-[tblr]{1,2})?-([a-z]+)$/

/** `classes` as the look draws them. Reactive: read it where the classes are used. */
export function lookClass(classes: string): string
export function lookClass(classes: string | undefined): string | undefined
export function lookClass(classes: string | undefined): string | undefined {
  const { scale, corners, motion, depth } = look()
  const suffix = interfaceScales[scale]?.suffix
  const reduced = motion === 'reduced'
  const flat = depth === 'flat'
  if (!classes || (!suffix && corners === 'rounded' && !reduced && !flat)) return classes
  const out: string[] = []
  for (const token of classes.split(/\s+/)) {
    if (!token) continue
    let [, variants = '', base = ''] = variantsAndBase.exec(token)!
    if (reduced) {
      if (variants.includes('motion-reduce:')) variants = variants.replace('motion-reduce:', '')
      else if (moving.test(base)) continue
    }
    if (flat && /^shadow(?:-|$)/.test(base) && base !== 'shadow-none') continue
    const size = sized.exec(base)?.[1]
    if (suffix && size && sizes.has(size)) base += '-' + suffix
    const radius = rounded.exec(base)?.[1]
    if (corners !== 'rounded' && radius && radii.has(radius)) base += '-' + corners
    out.push(variants + base)
  }
  return out.join(' ')
}
