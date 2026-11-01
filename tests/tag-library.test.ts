import { describe, expect, it } from 'vitest'
import { listTags, saveTag, tagSchema } from '../server/lib/tags'
import { systemInfo } from '../server/lib/system-info'
import { tagColors, tagLibrary } from '../shared/tag-library'
describe('tag library', () => {
  it('only offers presets the tag schema accepts, with unique names', () => {
    for (const preset of tagLibrary) {
      expect(tagSchema.safeParse(preset).success, preset.name).toBe(true)
      expect(tagColors).toContain(preset.color)
    }
    const names = tagLibrary.map(preset => preset.name.toLowerCase())
    expect(new Set(names).size).toBe(names.length)
    // The defaults every install starts with are not repeated in the library.
    const defaults = ['purchases', 'finance', 'travel', 'newsletters', 'personal', 'work']
    expect(names.filter(name => defaults.includes(name))).toEqual([])
  })
  it('stores the new colours', async () => {
    const { id } = await saveTag({
      name: 'Bills',
      color: 'orange',
      description: 'Unpaid invoices',
      bundle: true,
    })
    expect((await listTags()).find(tag => tag.id === id)).toMatchObject({ name: 'Bills', color: 'orange' })
    expect(tagSchema.safeParse({ name: 'X', color: 'chartreuse' }).success).toBe(false)
  })
})
describe('system information', () => {
  it('reports versions, storage and counts without secrets', async () => {
    const info = await systemInfo()
    expect(info.app.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(info.engines.postgres).toMatch(/^18\./)
    expect(info.storage.database).toBeGreaterThan(0)
    expect(info.counts.tags).toBeGreaterThanOrEqual(1)
    expect(info.stack.find(item => item.name === 'Nuxt')?.version).toBeTruthy()
    expect(JSON.stringify(info)).not.toMatch(/password|apiKey|token/i)
  })
})
