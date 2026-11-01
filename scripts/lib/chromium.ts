import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The newest Playwright Chromium on this machine, or PLAYWRIGHT_CHROMIUM. */
export function chromiumExecutable() {
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM
  if (fromEnv) return fromEnv
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright')
  const versions = existsSync(cache)
    ? readdirSync(cache)
        .filter(name => /^chromium-\d+$/.test(name))
        .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)))
    : []
  const candidates = [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
  ]
  for (const version of versions) {
    for (const candidate of candidates) {
      const path = join(cache, version, candidate)
      if (existsSync(path)) return path
    }
  }
  throw new Error(
    `No Chromium found in ${cache}. Set PLAYWRIGHT_CHROMIUM or run: bunx playwright-core install chromium`,
  )
}
