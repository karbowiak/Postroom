// The Appearance look: how lookClass rewrites classes, and that every step it names exists.
import { expect, test } from 'nsh/test'
import config from '../nsh.json'
import { defaultLook, look, lookClass } from '../ui/look'
import { interfaceScales, radiusSteps, tailwindSteps, textSteps } from '../ui/lookSteps'

test('leaves classes as they are with the default look', () => {
  look.set(defaultLook)
  expect(lookClass('text-small rounded-card shadow-sm animate-pulse')).toBe('text-small rounded-card shadow-sm animate-pulse')
})

test('picks the steps for the interface size and the corners', () => {
  look.set({ ...defaultLook, scale: 'large', corners: 'soft' })
  expect(lookClass('md:text-small text-foreground rounded-t-card rounded-full text-[13px]'))
    .toBe('md:text-small-lg text-foreground rounded-t-card-soft rounded-full text-[13px]')
  look.set({ ...defaultLook, scale: 'small', corners: 'square' })
  expect(lookClass('text-display rounded-dialog')).toBe('text-display-sm rounded-dialog-square')
})

test('Reduce motion drops animations and transitions and applies the motion-reduce variants', () => {
  look.set({ ...defaultLook, motion: 'reduced' })
  expect(lookClass('animate-pulse motion-reduce:animate-none transition-all duration-200 ease-out hover:bg-hover'))
    .toBe('animate-none hover:bg-hover')
  expect(lookClass('transition-none animate-none')).toBe('transition-none animate-none')
})

test('Flat depth drops shadows', () => {
  look.set({ ...defaultLook, depth: 'flat' })
  expect(lookClass('border shadow-sm shadow-[0_1px_2px_rgb(0_0_0/0.05)] shadow-none')).toBe('border shadow-none')
})

test('nsh.json has every step lookClass can name', () => {
  const steps = tailwindSteps()
  const tailwind = (config as { tailwind: { fontSize: Record<string, unknown>; radius: Record<string, unknown> } }).tailwind
  expect(tailwind.fontSize).toEqual(steps.fontSize)
  expect(tailwind.radius).toEqual(steps.radius)
  for (const name of Object.keys(textSteps)) {
    for (const scale of Object.values(interfaceScales)) if (scale) expect(steps.fontSize[`${name}-${scale.suffix}`]).toBeTruthy()
  }
  for (const name of Object.keys(radiusSteps)) expect(steps.radius[`${name}-square`]).toBe(0)
})
