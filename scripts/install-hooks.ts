import { existsSync, chmodSync } from 'node:fs'
import { resolve } from 'node:path'
import { git } from './lib/quality'

function install() {
  if (
    (process.env.CI && process.env.CI !== 'false') ||
    process.env.POSTROOM_SKIP_HOOK_INSTALL === '1' ||
    !existsSync('.git')
  ) {
    return
  }
  const cwd = process.cwd()
  let current = ''
  try {
    current = git(cwd, ['config', '--get', 'core.hooksPath']).trim()
  } catch {
    /* No custom path configured. */
  }
  if (current && resolve(cwd, current) !== resolve(cwd, '.githooks')) {
    throw new Error(
      'A custom core.hooksPath is already configured. Integrate .githooks into that setup before installing.',
    )
  }
  if (!current) {
    for (const hook of ['pre-commit', 'pre-push']) {
      const path = git(cwd, ['rev-parse', '--git-path', `hooks/${hook}`]).trim()
      if (existsSync(path)) {
        throw new Error(`An existing ${hook} hook needs integration; it was left unchanged.`)
      }
    }
  }
  for (const hook of ['pre-commit', 'pre-push']) chmodSync(`.githooks/${hook}`, 0o755)
  git(cwd, ['config', '--local', 'core.hooksPath', '.githooks'])
  console.log('Installed Postroom pre-commit and pre-push hooks.')
}
try {
  install()
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not install Git hooks.')
  process.exitCode = 1
}
