import { readFileSync } from 'node:fs'
import { Glob } from 'bun'
import type { NuxtConfig } from 'nuxt/schema'
import { describe, expect, it, vi } from 'vitest'

async function declaredLayers() {
  const { default: config } = await vi.importActual<{ default: NuxtConfig }>('../nuxt.config')
  const style = config.app?.head?.style?.find(tag => typeof tag === 'object' && tag.key === 'layer-order')
  if (!style || typeof style !== 'object') throw new Error('Missing layer-order style')
  const order = /^@layer ([\w, -]+);$/.exec(String(style.innerHTML))
  if (!order?.[1]) throw new Error('The layer-order style is not one @layer statement')
  return { style, layers: order[1].split(',').map(name => name.trim()) }
}

describe('cascade layer order', () => {
  it('is declared ahead of the Nuxt UI colours, with Postroom above Tailwind', async () => {
    const { style, layers } = await declaredLayers()
    // Nuxt UI renders its colours as a critical style in a later head entry.
    expect(style.tagPriority).toBe('critical')
    expect(layers.slice(0, 5)).toEqual(['properties', 'theme', 'base', 'components', 'utilities'])
    expect(layers.indexOf('postroom')).toBeGreaterThan(layers.indexOf('utilities'))
  })

  it('names every layer that Postroom styles use', async () => {
    const { layers } = await declaredLayers()
    const used = new Set<string>()
    for (const pattern of ['app/**/*.vue', 'app/assets/*.css']) {
      for (const file of new Glob(pattern).scanSync('.')) {
        const source = readFileSync(file, 'utf8')
        for (const match of source.matchAll(/@layer\s+([\w-]+)\s*\{|layer\(([\w-]+)\)/g)) {
          used.add(match[1] ?? match[2] ?? '')
        }
      }
    }
    expect(used.size).toBeGreaterThan(0)
    expect([...used].filter(name => !layers.includes(name))).toEqual([])
  })
})
