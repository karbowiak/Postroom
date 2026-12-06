import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { chromiumExecutable } from '../scripts/lib/chromium'

const cache = mkdtempSync(join(tmpdir(), 'postroom-chromium-'))
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(cache, { recursive: true, force: true })
})
function executable(version: number, binary: string) {
  const path = join(cache, `chromium-${version}`, binary)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, '')
  return path
}
it('uses an explicit executable before inspecting the cache', () => {
  vi.stubEnv('PLAYWRIGHT_CHROMIUM', '/fixture/chrome')
  vi.stubEnv('PLAYWRIGHT_BROWSERS_PATH', join(cache, 'missing'))
  expect(chromiumExecutable()).toBe('/fixture/chrome')
})
it('reports a missing cache with installation instructions', () => {
  vi.stubEnv('PLAYWRIGHT_CHROMIUM', '')
  vi.stubEnv('PLAYWRIGHT_BROWSERS_PATH', join(cache, 'missing'))
  expect(chromiumExecutable).toThrow('bunx playwright-core install chromium')
})
it.each([
  'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
  'chrome-linux64/chrome',
])('selects the newest available executable for %s', binary => {
  vi.stubEnv('PLAYWRIGHT_CHROMIUM', '')
  vi.stubEnv('PLAYWRIGHT_BROWSERS_PATH', cache)
  executable(8, binary)
  const newest = executable(12, binary)
  mkdirSync(join(cache, 'chromium-13'), { recursive: true })
  expect(chromiumExecutable()).toBe(newest)
})
