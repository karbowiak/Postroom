import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ESLint } from 'eslint'
import * as prettier from 'prettier'
import stylelint from 'stylelint'
import {
  assertBudget,
  assertComplexity,
  assertComplexityFile,
  parseComplexity,
  complexityOf,
  complexityFile,
  baselineFile,
  blobAt,
  git,
  hasHead,
  stagedSnapshot,
} from './lib/quality'

async function checkSource(cwd: string, path: string, source: string, eslint: ESLint) {
  const absolute = resolve(cwd, path)
  const info = await prettier.getFileInfo(absolute, { ignorePath: resolve(cwd, '.prettierignore') })
  const problems: string[] = []
  const results: ESLint.LintResult[] = []
  if (!info.ignored && info.inferredParser) {
    const options = await prettier.resolveConfig(absolute, { editorconfig: true })
    if (!(await prettier.check(source, { ...options, filepath: absolute }))) {
      problems.push(`${path}: formatting differs from Prettier`)
    }
  }
  if (/\.(?:[cm]?[jt]sx?|vue)$/.test(path) && !(await eslint.isPathIgnored(absolute))) {
    results.push(...(await eslint.lintText(source, { filePath: absolute, warnIgnored: false })))
  }
  if (/\.(?:css|vue)$/.test(path)) {
    const styles = await stylelint.lint({ code: source, codeFilename: absolute, formatter: 'string' })
    if (styles.errored || styles.results.some(result => result.warnings.length)) problems.push(styles.report)
  }
  return { results, problems }
}
async function checkStaged() {
  const cwd = process.cwd()
  const snapshot = stagedSnapshot(cwd)
  git(cwd, ['diff', '--cached', '--check'])
  assertBudget(hasHead(cwd) ? blobAt(cwd, 'HEAD', baselineFile) : null, snapshot.read(baselineFile))
  assertComplexityFile(
    hasHead(cwd) ? blobAt(cwd, 'HEAD', complexityFile) : null,
    snapshot.read(complexityFile),
  )
  if (!snapshot.files.length) return console.log('No staged source files to check.')
  if (!existsSync('.nuxt/eslint.config.mjs')) {
    throw new Error('Run bun install (or bun run prepare) before committing.')
  }
  const directory = mkdtempSync(join(tmpdir(), 'postroom-staged-'))
  const suppressions = join(directory, baselineFile)
  writeFileSync(suppressions, snapshot.read(baselineFile) || '{}')
  const eslint = new ESLint({ cwd, applySuppressions: true, suppressionsLocation: suppressions })
  const results: ESLint.LintResult[] = []
  const problems: string[] = []
  try {
    for (const path of snapshot.files) {
      const checked = await checkSource(cwd, path, snapshot.read(path)!, eslint)
      results.push(...checked.results)
      problems.push(...checked.problems)
    }
    const failing = results.filter(result => result.errorCount || result.warningCount)
    assertComplexity(parseComplexity(snapshot.read(complexityFile)), complexityOf(cwd, results))
    if (failing.length) problems.push(await (await eslint.loadFormatter('stylish')).format(failing))
    if (git(cwd, ['write-tree']).trim() !== snapshot.tree) {
      throw new Error('The Git index changed during checks. Retry the commit.')
    }
    if (problems.length) {
      throw new Error(
        problems.join('\n') + '\nRun bun run fix, review the changes, and stage the intended files again.',
      )
    }
    console.log(
      `Staged quality checks passed (${snapshot.files.length} files). Working files and index were not modified.`,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
await checkStaged().catch(error => {
  console.error(error instanceof Error ? error.message : 'Staged quality checks failed.')
  process.exitCode = 1
})
