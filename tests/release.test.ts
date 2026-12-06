import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const releaseScript = fileURLToPath(new URL('../scripts/release.ts', import.meta.url))
const released = '## [0.1.0] - 2026-12-06\n\n### Added\n\n- First release.\n'
let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'postroom-release-test-'))
  fixture('package.json', '{\n  "name": "postroom",\n  "version": "0.1.0",\n  "private": true\n}\n')
  fixture(
    'CHANGELOG.md',
    `# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Restore mail search.\n\n${released}`,
  )
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

function fixture(name: string, value: string) {
  writeFileSync(join(directory, name), value)
}

function read(name: string) {
  return readFileSync(join(directory, name), 'utf8')
}

function release(version: string, ...args: string[]) {
  return Bun.spawnSync([process.execPath, releaseScript, version, ...args], { cwd: directory })
}

function metadata(version: string) {
  fixture('output', '')
  const result = release(version, '--github-output', 'output', '--notes', 'notes.md')
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
  return read('output')
}

describe('release preparation', () => {
  it('moves Unreleased notes and changes the version without invoking Git', () => {
    const result = release('0.2.0')
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('git tag v0.2.0\ngit push origin v0.2.0')
    expect(read('package.json')).toContain('"version": "0.2.0"')
    expect(read('CHANGELOG.md')).toMatch(/## \[Unreleased\]\n\n## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}/)
    expect(metadata('0.2.0')).toContain('image-tags=0.2.0 0.2 latest\n')
    expect(read('notes.md')).toBe('### Fixed\n\n- Restore mail search.\n')
  })

  it('refuses an older or malformed version without writing release files', () => {
    const changelog = read('CHANGELOG.md')
    for (const version of ['0.0.9', '0.2.0-rc.01', '0.2.0+build']) {
      expect(release(version).exitCode).toBe(1)
    }
    expect(read('CHANGELOG.md')).toBe(changelog)
    expect(read('package.json')).toContain('"version": "0.1.0"')
  })
})

describe('tag validation', () => {
  it('uses increasing Android codes and confines candidates to their exact tags', () => {
    expect(release('1.0.0-beta').exitCode).toBe(0)
    const beta = metadata('1.0.0-beta')
    expect(beta).toContain('image-tags=1.0.0-beta\nprerelease=true\n')
    expect(beta).toContain('android-version-code=10002\n')

    fixture(
      'CHANGELOG.md',
      read('CHANGELOG.md').replace('## [Unreleased]', '## [Unreleased]\n\n- Final notes.'),
    )
    expect(release('1.0.0').exitCode).toBe(0)
    const stable = metadata('1.0.0')
    expect(stable).toContain('image-tags=1.0.0 1.0 1 latest\nprerelease=false\n')
    expect(stable).toContain('android-version-code=10003\n')
  })

  it('fails a tag with missing notes or a different package version', () => {
    const args = ['--github-output', 'output', '--notes', 'notes.md']
    expect(release('0.2.0', ...args).stderr.toString()).toContain('Missing a populated 0.2.0 release section')
    fixture('package.json', '{"version": "0.2.0"}')
    expect(release('0.1.0', ...args).stderr.toString()).toContain('package.json must match the 0.1.0 tag')
  })
})
