import { expect, open, test } from 'nsh/test'
import { share } from '../state/query'

// tests/QueryProbe.tsx counts fetches and shows two components sharing one query.
test('shares cached queries and reloads them after invalidation', async () => {
  const app = await open('./QueryProbe.tsx')
  await app.waitFor('text:a: 1 items, fetched 1')
  expect(app.texts()).toContain('b: 1 items, fetched 1')
  await app.press('label:Add')
  await app.waitFor('text:a: 2 items, fetched 2')
  expect(app.texts()).toContain('b: 2 items, fetched 2')
  await app.press('label:Other key')
  await app.waitFor('text:a: 0 items, fetched 3')
  await app.press('label:Fail')
  await app.waitFor('text:error: boom')
})

test('drops entries nobody observes: the oldest beyond two, and all after a while', async () => {
  const app = await open('./QueryProbe.tsx')
  await app.waitFor('text:cached a: A')
  const measure = async (expected: number) => {
    await app.press('label:Measure')
    await app.waitFor('text:cache size: ' + expected)
  }
  await measure(1)
  await app.press('label:Show b')
  await app.waitFor('text:cached b: B')
  await measure(2)
  await app.press('label:Show c')
  await app.waitFor('text:cached c: C')
  await measure(3)
  // A fourth key: three idle entries would be one too many, so the least recently used goes.
  await app.press('label:Show d')
  await app.waitFor('text:cached d: D')
  await measure(3)
  // After the idle time only the entry on screen stays.
  await app.press('label:Later')
  await measure(1)
  expect(app.texts()).toContain('cached d: D')
})

test('a write resolves before the queries it changes have loaded again', async () => {
  const app = await open('./QueryProbe.tsx')
  await app.waitFor('text:slow: 1')
  await app.press('label:Write')
  // The write is done while its reload still waits.
  await app.waitFor('text:write: write done')
  expect(app.texts()).toContain('slow: 1 (loading)')
  await app.press('label:Release')
  await app.waitFor('text:slow: 2')
})

test('re-runs a query invalidated while its previous fetch was in flight', async () => {
  const app = await open('./QueryProbe.tsx')
  await app.waitFor('text:chained: - fetches:1')
  await app.press('label:Invalidate chain')
  await app.press('label:Release chain')
  await app.waitFor('text:chained: 2 fetches:2')
})

test('a reload that returns equal data rebuilds nothing; a changed one does', async () => {
  const app = await open('./QueryProbe.tsx')
  await app.waitFor('text:same fetches: 1')
  await app.waitFor('text:same: v1 built 2')
  await app.press('label:Reload same')
  await app.waitFor('text:same fetches: 2')
  expect(app.texts()).toContain('same: v1 built 2')
  await app.press('label:Change same')
  await app.waitFor('text:same: v2 built 3')
})

test('share keeps the parts a reload left unchanged', () => {
  const before = { total: 2, rows: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }] }
  expect(share(before, JSON.parse(JSON.stringify(before)))).toBe(before)
  const after = share(before, { total: 3, rows: [{ id: 1, name: 'a' }, { id: 2, name: 'B' }, { id: 3, name: 'c' }] })
  expect(after).not.toBe(before)
  expect(after.rows[0]).toBe(before.rows[0])
  expect(after.rows[1]).not.toBe(before.rows[1])
  expect(after).toEqual({ total: 3, rows: [{ id: 1, name: 'a' }, { id: 2, name: 'B' }, { id: 3, name: 'c' }] })
  // A key that appears or goes away is a change, even when its value is undefined.
  expect(share({ a: 1 } as Record<string, unknown>, { a: 1, b: undefined })).not.toBe(share({ a: 1 }, { a: 1 }))
  expect(share([1, 2], [1])).toEqual([1])
})
