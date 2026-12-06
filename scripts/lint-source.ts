import { ESLint } from 'eslint'
import { checkComplexity } from './lib/quality'

// The CLI owns warnings, unused suppressions and their exit codes. Its JSON
// results include the suppressed diagnostics the complexity budget measures.
const child = Bun.spawn(['eslint', '.', '--max-warnings=0', '--format=json'], {
  stdout: 'pipe',
  stderr: 'inherit',
})
const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()])
process.exitCode = status
if (output.trim()) {
  const results: ESLint.LintResult[] = JSON.parse(output)
  const formatter = await new ESLint().loadFormatter('stylish')
  const diagnostics = await formatter.format(results)
  if (diagnostics) console.log(diagnostics)
  if (status === 0) {
    try {
      checkComplexity(results)
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Code-smell checks failed.')
      process.exitCode = 1
    }
  }
}
