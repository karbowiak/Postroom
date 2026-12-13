// The interface sizes and corner styles the Appearance settings choose between, as Tailwind steps.
// Tailwind sizes and radii are fixed numbers in nsh.json, so each choice has steps of its own:
// `text-small` at the Large size is `text-small-lg`, `rounded-card` with Soft corners is
// `rounded-card-soft`. scripts/write-theme.ts writes them into nsh.json; ui/look.ts picks among them.

/** The type scale at the Default size: [font size, line height]. */
export const textSteps = {
  tiny: [10, 1.4], label: [11, 1.4], meta: [12, 1.4], small: [13, 1.4], body: [14, 1.45], lead: [15, 1.5],
  heading: [16, 1.4], title: [18, 1.35], page: [22, 1.25], hero: [24, 1.2], display: [32, 1.15],
} as const satisfies Record<string, readonly [number, number]>

/** Each interface size's step suffix and how it scales the type; Default uses the steps above. */
export const interfaceScales = {
  small: { suffix: 'sm', factor: 0.93 },
  default: null,
  large: { suffix: 'lg', factor: 1.07 },
  larger: { suffix: 'xl', factor: 1.15 },
} as const

/** Corner radii with Rounded corners, and their Soft and Square counterparts. */
export const radiusSteps = {
  card: { rounded: 14, soft: 8, square: 0 },
  row: { rounded: 10, soft: 6, square: 0 },
  control: { rounded: 8, soft: 5, square: 0 },
  dialog: { rounded: 18, soft: 10, square: 0 },
} as const

/** A font size scaled to the nearest half point. */
const scaled = (size: number, factor: number) => Math.round(size * factor * 2) / 2

/** nsh.json's "tailwind" `fontSize` and `radius`: the defaults and every size's and corner style's steps. */
export function tailwindSteps() {
  const fontSize: Record<string, [number, number]> = {}
  for (const [name, [size, leading]] of Object.entries(textSteps)) {
    fontSize[name] = [size, leading]
    for (const scale of Object.values(interfaceScales)) {
      if (scale) fontSize[`${name}-${scale.suffix}`] = [scaled(size, scale.factor), leading]
    }
  }
  const radius: Record<string, number> = {}
  for (const [name, steps] of Object.entries(radiusSteps)) {
    radius[name] = steps.rounded
    radius[`${name}-soft`] = steps.soft
    radius[`${name}-square`] = steps.square
  }
  return { fontSize, radius }
}
