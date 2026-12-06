import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const releaseScript = fileURLToPath(new URL('../scripts/release.ts', import.meta.url))
const released = '## [0.1.0] - 2026-12-06\n\n### Added\n\n- First release.\n'
const appVersionFile = 'src-tauri/tauri.conf.json'
let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'postroom-release-test-'))
  mkdirSync(join(directory, 'src-tauri'))
  fixture('package.json', '{\n  "name": "postroom",\n  "version": "0.1.0",\n  "private": true\n}\n')
  fixture(appVersionFile, '{\n  "version": "0.1.4",\n  "productName": "Postroom"\n}\n')
  fixture(
    'CHANGELOG.md',
    `# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Restore mail search.\n\n${released}`,
  )
  fixture(
    'CHANGELOG-apps.md',
    '# App changelog\n\n## [Unreleased]\n\n- Update the tray.\n\n## [0.1.4]\n\n- Last combined release.\n',
  )
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

function fixture(name: string, value: string) {
  writeFileSync(join(directory, name), value)
}

function read(name: string) {
  return readFileSync(join(directory, name), 'utf8')
}

function release(...args: string[]) {
  return Bun.spawnSync([process.execPath, releaseScript, ...args], { cwd: directory })
}

const ciOutput = ['--github-output', 'output', '--notes', 'notes.md']

function metadata(kind: 'app' | 'server', version: string, ...args: string[]) {
  fixture('output', '')
  const result = release(kind, version, ...ciOutput, ...args)
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
  return read('output')
}

describe('release preparation', () => {
  it('moves only the server notes and version and prints the server tag commands', () => {
    const appNotes = read('CHANGELOG-apps.md')
    const result = release('server', '0.2.0')
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('git tag v0.2.0\ngit push origin v0.2.0')
    expect(read('package.json')).toContain('"version": "0.2.0"')
    expect(read('CHANGELOG.md')).toMatch(/## \[Unreleased\]\n\n## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}/)
    expect(read('CHANGELOG-apps.md')).toBe(appNotes)
    expect(read(appVersionFile)).toContain('"version": "0.1.4"')
    expect(metadata('server', '0.2.0')).toBe('version=0.2.0\nimage-tags=0.2.0 0.2 latest\nprerelease=false\n')
    expect(read('notes.md')).toBe('### Fixed\n\n- Restore mail search.\n')
  })

  it('prepares both 0.1.6 tags for the same commit and keeps release notes separate', () => {
    const serverNotes = read('CHANGELOG.md')
    const result = release('app', '0.1.6')
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('git tag app-v0.1.6\ngit push origin app-v0.1.6')
    expect(result.stdout.toString()).toContain('wait for its CI run before pushing v0.1.6')
    expect(read(appVersionFile)).toContain('"version": "0.1.6"')
    expect(read('CHANGELOG-apps.md')).toMatch(/## \[Unreleased\]\n\n## \[0\.1\.6\] - \d{4}-\d{2}-\d{2}/)
    expect(read('CHANGELOG.md')).toBe(serverNotes)
    expect(read('package.json')).toContain('"version": "0.1.0"')
    const args = ['--run-number', '45']
    expect(metadata('app', '0.1.6', ...args)).toBe(
      'version=0.1.6\nandroid-version-code=10045\nprerelease=false\n',
    )
    expect(read('notes.md')).toBe('- Update the tray.\n')
    expect(metadata('app', '0.1.6', ...args)).toContain('android-version-code=10045\n')
    const server = release('server', '0.1.6')
    expect(server.exitCode).toBe(0)
    expect(server.stdout.toString()).toContain('git tag v0.1.6\ngit push origin v0.1.6')
    expect(read('package.json')).toContain('"version": "0.1.6"')
    expect(metadata('server', '0.1.6')).toContain('image-tags=0.1.6 0.1 latest\n')
    expect(read('notes.md')).toBe('### Fixed\n\n- Restore mail search.\n')
  })

  it('refuses an older or malformed version without writing release files', () => {
    const changelog = read('CHANGELOG.md')
    for (const version of ['0.0.9', '0.2.0-rc.01', '0.2.0+build']) {
      expect(release('server', version).exitCode).toBe(1)
    }
    expect(read('CHANGELOG.md')).toBe(changelog)
    expect(read('package.json')).toContain('"version": "0.1.0"')
  })

  it('skips version 0.1.5 on both release lines', () => {
    expect(release('server', '0.1.5').stderr.toString()).toContain('Split releases start at 0.1.6')
    expect(release('server', '0.1.5', ...ciOutput).stderr.toString()).toContain(
      'Split releases start at 0.1.6',
    )
    expect(release('app', '0.1.5').stderr.toString()).toContain('Split releases start at 0.1.6')
    expect(release('app', '0.1.5', ...ciOutput, '--run-number', '45').stderr.toString()).toContain(
      'Split releases start at 0.1.6',
    )
  })
})

describe('tag validation', () => {
  it('confines server candidates to their exact image tags', () => {
    expect(release('server', '1.0.0-beta').exitCode).toBe(0)
    expect(metadata('server', '1.0.0-beta')).toContain('image-tags=1.0.0-beta\nprerelease=true\n')

    fixture(
      'CHANGELOG.md',
      read('CHANGELOG.md').replace('## [Unreleased]', '## [Unreleased]\n\n- Final notes.'),
    )
    expect(release('server', '1.0.0').exitCode).toBe(0)
    expect(metadata('server', '1.0.0')).toContain('image-tags=1.0.0 1.0 1 latest\nprerelease=false\n')
  })

  it('uses increasing Android codes from the existing workflow for app candidates and stable tags', () => {
    expect(release('app', '0.1.6-beta').exitCode).toBe(0)
    const beta = metadata('app', '0.1.6-beta', '--run-number', '45')
    expect(beta).toContain('android-version-code=10045\nprerelease=true\n')
    fixture(
      'CHANGELOG-apps.md',
      read('CHANGELOG-apps.md').replace('## [Unreleased]', '## [Unreleased]\n\n- Final notes.'),
    )
    expect(release('app', '0.1.6').exitCode).toBe(0)
    expect(metadata('app', '0.1.6', '--run-number', '47')).toContain(
      'android-version-code=10047\nprerelease=false\n',
    )
  })

  it.each([
    ['server', 'package.json', 'v', []],
    ['app', appVersionFile, 'app-v', ['--run-number', '45']],
  ])('fails a %s tag with missing notes or a mismatched version file', (kind, manifest, prefix, args) => {
    expect(release(kind, '0.2.0', ...ciOutput, ...args).stderr.toString()).toContain(
      'Missing a populated 0.2.0 release section',
    )
    expect(release(kind, '0.1.6').exitCode).toBe(0)
    fixture(manifest, '{"version": "0.2.0"}')
    expect(release(kind, '0.1.6', ...ciOutput, ...args).stderr.toString()).toContain(
      `${manifest} must match the ${prefix}0.1.6 tag`,
    )
  })

  it('requires a mode, version, and notes path and accepts a run number only for apps', () => {
    expect(release('0.1.0', ...ciOutput).exitCode).toBe(1)
    expect(release('server', '0.1.0', '--github-output', 'output').exitCode).toBe(1)
    expect(release('server', '0.1.0', ...ciOutput, '--run-number', '45').exitCode).toBe(1)
    expect(release('app', '0.1.4', ...ciOutput).exitCode).toBe(1)
    expect(() => read('output')).toThrow('ENOENT')
  })

  it('rejects invalid Android build numbers before writing CI metadata', () => {
    expect(release('app', '0.1.6').exitCode).toBe(0)
    for (const number of ['0', '01', '-1', '2099990001']) {
      expect(release('app', '0.1.6', ...ciOutput, `--run-number=${number}`).stderr.toString()).toContain(
        'Use a positive Actions run number within the Android version code range.',
      )
    }
    expect(() => read('output')).toThrow('ENOENT')
    expect(() => read('notes.md')).toThrow('ENOENT')
    expect(metadata('app', '0.1.6', '--run-number', '2099990000')).toContain(
      'android-version-code=2100000000\n',
    )
  })
})
