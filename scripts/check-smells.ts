import { readFileSync, writeFileSync } from 'node:fs'
import { ESLint } from 'eslint'
import { assertComplexity, complexityFile, complexityOf, parseComplexity } from './lib/quality'

try {
  const eslint = new ESLint({ applySuppressions: true })
  const results = await eslint.lintFiles(['.'])
  const observed = complexityOf(process.cwd(), results)
  assertComplexity(parseComplexity(readFileSync(complexityFile, 'utf8')), observed)
  if (process.argv.includes('--prune')) {
    writeFileSync(complexityFile, JSON.stringify(observed, null, 2) + '\n')
  }
  console.log('Code smells: no increase in cognitive complexity.')
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Code-smell checks failed.')
  process.exitCode = 1
}
