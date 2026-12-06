import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertBudget,
  assertComplexity,
  budgetGrowth,
  complexityOf,
  git,
  parseBudget,
  pushCommits,
  stagedSnapshot,
} from '../scripts/lib/quality'
import type { ESLint, Linter } from 'eslint'

const project = fileURLToPath(new URL('..', import.meta.url))
let directory = ''
function write(path: string, source: string) {
  writeFileSync(join(directory, path), source)
}
function commit() {
  return spawnSync('git', ['commit', '-m', 'Fixture change'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, CI: '', POSTROOM_SKIP_HOOK_INSTALL: '' },
  })
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'postroom-quality-test-'))
  git(directory, ['init', '--quiet'])
  git(directory, ['config', 'user.name', 'Quality fixture'])
  git(directory, ['config', 'user.email', 'quality@example.test'])
  git(directory, ['config', 'commit.gpgsign', 'false'])
  git(directory, ['config', 'core.hooksPath', '.git/hooks'])
  symlinkSync(join(project, 'node_modules'), join(directory, 'node_modules'), 'dir')
  symlinkSync(join(project, 'scripts'), join(directory, 'scripts'), 'dir')
  mkdirSync(join(directory, '.nuxt'))
  mkdirSync(join(directory, '.githooks'))
  for (const hook of ['pre-commit', 'pre-push']) {
    write(`.githooks/${hook}`, readFileSync(join(project, '.githooks', hook), 'utf8'))
    chmodSync(join(directory, '.githooks', hook), 0o755)
  }
  write('.gitignore', '/node_modules\n/scripts\n/.nuxt\n')
  write('.nuxt/eslint.config.mjs', 'export default []\n')
  write(
    'eslint.config.mjs',
    "export default [{ files: ['**/*.js'], rules: { 'no-unused-vars': 'error' } }]\n",
  )
  write('.prettierrc.json', '{"semi":false,"singleQuote":true}\n')
  write('.prettierignore', '')
  write('.stylelintrc.json', '{"rules":{"declaration-block-no-duplicate-properties":true}}\n')
  write('eslint-suppressions.json', '{}\n')
  write('quality-complexity.json', '{}\n')
  git(directory, ['add', '.'])
  git(directory, ['commit', '--quiet', '-m', 'Initial fixture'])
  git(directory, ['config', 'core.hooksPath', '.githooks'])
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

describe('Staged Git hooks', () => {
  it('checks the staged blob even if the working copy has already been fixed', () => {
    write('example.js', 'export const value=1;\n')
    git(directory, ['add', 'example.js'])
    write('example.js', 'export const value = 1\n')
    const before = git(directory, ['write-tree']).trim()
    const result = commit()
    expect(result.status).not.toBe(0)
    expect(result.stdout + result.stderr).toContain('formatting differs')
    expect(git(directory, ['write-tree']).trim()).toBe(before)
    expect(readFileSync(join(directory, 'example.js'), 'utf8')).toBe('export const value = 1\n')
  })
  it('commits a clean staged version without touching unfinished working edits', () => {
    write('example.js', 'export const value = 1\n')
    git(directory, ['add', 'example.js'])
    write('example.js', 'unfinished syntax {\n')
    const result = commit()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(git(directory, ['show', 'HEAD:example.js'])).toBe('export const value = 1\n')
    expect(readFileSync(join(directory, 'example.js'), 'utf8')).toBe('unfinished syntax {\n')
  })
  it('blocks new lint violations and leaves the staged source intact', () => {
    write('example.js', 'const unused = 1\n')
    git(directory, ['add', 'example.js'])
    const result = commit()
    expect(result.status).not.toBe(0)
    expect(result.stdout + result.stderr).toContain('no-unused-vars')
    expect(git(directory, ['show', ':example.js'])).toBe('const unused = 1\n')
  })
  it('runs Stylelint against staged CSS even if the working file is repaired', () => {
    write('example.css', '.example {\n  color: #fff;\n  color: #000;\n}\n')
    git(directory, ['add', 'example.css'])
    write('example.css', '.example {\n  color: #000;\n}\n')
    const result = commit()
    expect(result.status).not.toBe(0)
    expect(result.stdout + result.stderr).toContain('declaration-block-no-duplicate-properties')
    expect(readFileSync(join(directory, 'example.css'), 'utf8')).toBe('.example {\n  color: #000;\n}\n')
  })
  it('does not accept a larger suppression baseline', () => {
    write(
      'eslint-suppressions.json',
      JSON.stringify({ 'example.js': { '@typescript-eslint/no-explicit-any': { count: 1 } } }),
    )
    git(directory, ['add', 'eslint-suppressions.json'])
    const result = commit()
    expect(result.status).not.toBe(0)
    expect(result.stdout + result.stderr).toContain('Lint debt cannot increase')
  })
  it('handles unusual filenames and keeps an immutable snapshot when another process stages changes', () => {
    const path = 'odd name\næ.js'
    write(path, 'export const value = 1\n')
    git(directory, ['add', path])
    const snapshot = stagedSnapshot(directory)
    write(path, 'export const value = 2\n')
    git(directory, ['add', path])
    expect(snapshot.files).toEqual([path])
    expect(snapshot.read(path)).toBe('export const value = 1\n')
    expect(git(directory, ['write-tree']).trim()).not.toBe(snapshot.tree)
  })
  it('does not overwrite an existing custom hook installation', () => {
    git(directory, ['config', 'core.hooksPath', 'custom-hooks'])
    const result = spawnSync(process.execPath, [resolve(project, 'scripts/install-hooks.ts')], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, CI: '', POSTROOM_SKIP_HOOK_INSTALL: '' },
    })
    expect(result.status).not.toBe(0)
    expect(git(directory, ['config', '--get', 'core.hooksPath']).trim()).toBe('custom-hooks')
  })
})

describe('Quality debt budgets', () => {
  it('allows reductions but rejects new files and new findings', () => {
    const prior = { 'existing.ts': { '@typescript-eslint/no-explicit-any': { count: 2 } } }
    expect(
      budgetGrowth(parseBudget(JSON.stringify(prior)), {
        'existing.ts': { '@typescript-eslint/no-explicit-any': { count: 1 } },
      }),
    ).toEqual([])
    expect(() =>
      assertBudget(
        JSON.stringify(prior),
        JSON.stringify({ 'new.ts': { '@typescript-eslint/no-explicit-any': { count: 1 } } }),
      ),
    ).toThrow('cannot increase')
    expect(() => assertBudget('{}', null)).toThrow('cannot be deleted')
    expect(() => parseBudget('{"x.ts":{"no-undef":{"count":1}}}')).toThrow()
    expect(() => parseBudget('{"../x.ts":{}}')).toThrow()
  })
  it('catches an existing function getting more complex even when the finding count stays the same', () => {
    const previous = { 'file.ts': { peak: 32, total: 54 } }
    expect(() => assertComplexity(previous, { 'file.ts': { peak: 33, total: 54 } })).toThrow(
      'cannot increase',
    )
    expect(() => assertComplexity(previous, { 'file.ts': { peak: 32, total: 55 } })).toThrow(
      'cannot increase',
    )
    expect(() => assertComplexity(previous, { 'file.ts': { peak: 31, total: 52 } })).not.toThrow()
  })
  it('counts both new and already suppressed complexity findings', () => {
    const message = (score: number): Linter.SuppressedLintMessage => ({
      ruleId: 'sonarjs/cognitive-complexity',
      severity: 2,
      line: 1,
      column: 1,
      message: `Refactor this function to reduce its Cognitive Complexity from ${score} to the 20 allowed.`,
      suppressions: [],
    })
    const result: ESLint.LintResult = {
      filePath: join(directory, 'file.ts'),
      messages: [message(22)],
      suppressedMessages: [message(32)],
      errorCount: 1,
      warningCount: 0,
      fatalErrorCount: 0,
      fixableErrorCount: 0,
      fixableWarningCount: 0,
      usedDeprecatedRules: [],
    }
    expect(complexityOf(directory, [result])).toEqual({ 'file.ts': { peak: 32, total: 54 } })
  })
  it('checks every push destination and ignores branch deletions', () => {
    const a = 'a'.repeat(40)
    const b = 'b'.repeat(40)
    const c = 'c'.repeat(40)
    const zero = '0'.repeat(40)
    const pushes = pushCommits(
      `refs/heads/main ${a} refs/heads/main ${b}\nrefs/heads/copy ${a} refs/heads/copy ${c}\n(delete) ${zero} refs/heads/old ${b}\n`,
    )
    expect([...pushes.get(a)!]).toEqual([b, c])
    expect(pushes.size).toBe(1)
    expect(() => pushCommits('bad input')).toThrow('Invalid Git')
    expect(pushCommits(`refs/heads/main ${a} refs/heads/new ${zero}`).get(a)?.has(null)).toBe(true)
  })
})
