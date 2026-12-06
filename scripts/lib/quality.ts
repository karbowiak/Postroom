import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import { relative } from 'node:path'
import type { ESLint } from 'eslint'

export const baselineFile = 'eslint-suppressions.json'
export const complexityFile = 'quality-complexity.json'
export const debtRules = [
  '@typescript-eslint/no-explicit-any',
  'vue/require-default-prop',
  'sonarjs/cognitive-complexity',
  'sonarjs/no-identical-functions',
  'sonarjs/no-duplicated-branches',
] as const
const budgetSchema = z.record(
  z
    .string()
    .refine(
      path => !path.startsWith('/') && !path.split(/[\\/]/).includes('..'),
      'Use repository-relative paths',
    ),
  z.partialRecord(z.enum(debtRules), z.object({ count: z.number().int().positive() }).strict()),
)
export type LintBudget = z.infer<typeof budgetSchema>
export function parseBudget(source: string | null): LintBudget {
  return source === null ? {} : budgetSchema.parse(JSON.parse(source))
}
export function budgetGrowth(before: LintBudget, after: LintBudget) {
  const increases: string[] = []
  for (const [path, rules] of Object.entries(after)) {
    for (const [rule, entry] of Object.entries(rules)) {
      const previous = before[path]?.[rule as keyof typeof rules]?.count || 0
      if (entry.count > previous) increases.push(`${path}: ${rule} (${previous} → ${entry.count})`)
    }
  }
  return increases
}
export function assertBudget(before: string | null, after: string | null) {
  const current = parseBudget(after)
  // The first adoption records existing debt. Once present, the file cannot
  // disappear or grow, including through a partially staged baseline change.
  if (before === null) return
  if (after === null) throw new Error('The lint baseline cannot be deleted. Prune it as debt is fixed.')
  const growth = budgetGrowth(parseBudget(before), current)
  if (growth.length) {
    throw new Error(
      `Lint debt cannot increase:\n${growth.join('\n')}\nFix the findings instead of enlarging ${baselineFile}.`,
    )
  }
}
const complexitySchema = z.record(
  z.string(),
  z.object({ peak: z.number().int().positive(), total: z.number().int().positive() }).strict(),
)
export type ComplexityBudget = z.infer<typeof complexitySchema>
export function parseComplexity(source: string | null): ComplexityBudget {
  return source === null ? {} : complexitySchema.parse(JSON.parse(source))
}
export function assertComplexity(before: ComplexityBudget, after: ComplexityBudget) {
  const growth = Object.entries(after).filter(
    ([path, value]) => value.peak > (before[path]?.peak || 0) || value.total > (before[path]?.total || 0),
  )
  if (growth.length) {
    throw new Error(
      `Cognitive complexity cannot increase:\n${growth.map(([path, value]) => `${path}: peak ${value.peak}, total ${value.total}`).join('\n')}\nRefactor the affected functions; do not raise the budget.`,
    )
  }
}
export function complexityOf(cwd: string, results: ESLint.LintResult[]): ComplexityBudget {
  const metrics: ComplexityBudget = {}
  for (const result of results) {
    const scores = [...result.messages, ...result.suppressedMessages]
      .filter(message => message.ruleId === 'sonarjs/cognitive-complexity')
      .map(message => Number(/Complexity from (\d+) to/.exec(message.message)?.[1]))
    if (!scores.length) continue
    if (scores.some(score => !Number.isFinite(score))) {
      throw new Error(
        'SonarJS changed its complexity diagnostic. Update the quality checker before proceeding.',
      )
    }
    metrics[relative(cwd, result.filePath).split('\\').join('/')] = {
      peak: Math.max(...scores),
      total: scores.reduce((sum, value) => sum + value, 0),
    }
  }
  return metrics
}
export function checkComplexity(results: ESLint.LintResult[]) {
  const observed = complexityOf(process.cwd(), results)
  assertComplexity(parseComplexity(readFileSync(complexityFile, 'utf8')), observed)
  console.log('Code smells: no increase in cognitive complexity.')
  return observed
}
export function assertComplexityFile(before: string | null, after: string | null) {
  const current = parseComplexity(after)
  if (before === null) return
  if (after === null) throw new Error('The complexity budget cannot be deleted.')
  assertComplexity(parseComplexity(before), current)
}
export function git(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  })
}
export function hasHead(cwd: string) {
  try {
    git(cwd, ['rev-parse', '--verify', 'HEAD'])
    return true
  } catch {
    return false
  }
}
export function blobAt(cwd: string, ref: string, path: string) {
  const tree = git(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{tree}`]).trim()
  const oid = git(cwd, ['ls-tree', '--format=%(objectname)', tree, '--', path]).trim()
  return oid ? git(cwd, ['cat-file', 'blob', oid]) : null
}
export function stagedSnapshot(cwd: string) {
  const tree = git(cwd, ['write-tree']).trim()
  const changed = git(cwd, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])
    .split('\0')
    .filter(Boolean)
  const entries = new Map(
    git(cwd, ['ls-files', '--stage', '-z'])
      .split('\0')
      .filter(Boolean)
      .map(line => {
        const at = line.indexOf('\t')
        const [mode, oid, stage] = line.slice(0, at).split(' ')
        if (stage !== '0') throw new Error('Resolve merge conflicts before committing.')
        return [line.slice(at + 1), { mode: mode!, oid: oid! }] as const
      }),
  )
  const read = (path: string) => {
    const entry = entries.get(path)
    return entry ? git(cwd, ['cat-file', 'blob', entry.oid]) : null
  }
  return { tree, files: changed.filter(path => /^100(?:644|755)$/.test(entries.get(path)?.mode || '')), read }
}
export function pushCommits(input: string) {
  const commits = new Map<string, Set<string | null>>()
  for (const line of input.trim().split('\n').filter(Boolean)) {
    const parts = line.trim().split(/\s+/)
    if (
      parts.length !== 4 ||
      !parts[1] ||
      !parts[3] ||
      !/^[\da-f]{40}(?:[\da-f]{24})?$/.test(parts[1]) ||
      !/^[\da-f]{40}(?:[\da-f]{24})?$/.test(parts[3])
    ) {
      throw new Error('Invalid Git pre-push input.')
    }
    if (/^0+$/.test(parts[1])) continue
    const destinations = commits.get(parts[1]) || new Set<string | null>()
    destinations.add(/^0+$/.test(parts[3]) ? null : parts[3])
    commits.set(parts[1], destinations)
  }
  return commits
}
