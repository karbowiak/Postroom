import { writeFileSync } from 'node:fs'
import { ESLint } from 'eslint'
import { checkComplexity, complexityFile } from './lib/quality'

try {
  const eslint = new ESLint({ applySuppressions: true })
  const results = await eslint.lintFiles(['.'])
  const observed = checkComplexity(results)
  if (process.argv.includes('--prune')) {
    writeFileSync(complexityFile, JSON.stringify(observed, null, 2) + '\n')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Code-smell checks failed.')
  process.exitCode = 1
}
