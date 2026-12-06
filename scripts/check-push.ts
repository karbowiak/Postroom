import { spawnSync } from 'node:child_process'
import {
  assertBudget,
  assertComplexityFile,
  complexityFile,
  baselineFile,
  blobAt,
  git,
  pushCommits,
} from './lib/quality'

// The pre-push hook stays fast: the pre-commit hook already formats and lints staged
// content, and CI runs types and tests. Here we only stop budget growth and secrets.
function checkBudgets(cwd: string, oid: string, destinations: Set<string | null>) {
  for (const previous of destinations) {
    assertBudget(previous ? blobAt(cwd, previous, baselineFile) : null, blobAt(cwd, oid, baselineFile))
    assertComplexityFile(
      previous ? blobAt(cwd, previous, complexityFile) : null,
      blobAt(cwd, oid, complexityFile),
    )
  }
}
function scanSecrets(cwd: string, oids: string[]) {
  const found = spawnSync('gitleaks', ['version'], { stdio: 'ignore' })
  if (found.error) {
    console.warn(
      'gitleaks is not installed; CI still scans for secrets. Install it with: brew install gitleaks',
    )
    return
  }
  // Scan only commits that the remote does not have yet.
  const range = [...oids, '--not', '--remotes'].join(' ')
  const result = spawnSync(
    'gitleaks',
    ['git', cwd, '--redact', '--no-banner', '--log-level=warn', `--log-opts=${range}`],
    { stdio: 'inherit' },
  )
  if (result.status !== 0) throw new Error('gitleaks found a possible secret in the commits you are pushing.')
}
try {
  const cwd = process.cwd()
  const input = process.stdin.isTTY ? '' : await Bun.stdin.text()
  const commits = input.trim()
    ? pushCommits(input)
    : new Map([[git(cwd, ['rev-parse', 'HEAD']).trim(), new Set<string | null>([null])]])
  for (const [oid, previous] of commits) checkBudgets(cwd, oid, previous)
  scanSecrets(cwd, [...commits.keys()])
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Pre-push checks failed.')
  process.exitCode = 1
}
