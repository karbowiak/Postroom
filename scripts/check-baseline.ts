import { readFileSync } from 'node:fs'
import {
  baselineFile,
  complexityFile,
  assertBudget,
  assertComplexityFile,
  blobAt,
  hasHead,
} from './lib/quality'

const cwd = process.cwd()
try {
  const current = readFileSync(baselineFile, 'utf8')
  const ref = process.env.QUALITY_BASE_REF
  const base = ref && !/^0+$/.test(ref) ? ref : hasHead(cwd) ? 'HEAD' : null
  assertBudget(base ? blobAt(cwd, base, baselineFile) : null, current)
  assertComplexityFile(base ? blobAt(cwd, base, complexityFile) : null, readFileSync(complexityFile, 'utf8'))
  console.log('Lint baseline: no increase in existing debt.')
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not validate the lint baseline.')
  process.exitCode = 1
}
