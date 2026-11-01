import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'dotenv'
import {
  assertBudget,
  assertComplexityFile,
  complexityFile,
  baselineFile,
  blobAt,
  git,
  pushCommits,
} from './lib/quality'

function command(directory: string, args: string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync(process.execPath, args, { cwd: directory, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Quality command failed: bun ${args.join(' ')}`)
}
function checkSnapshot(cwd: string, oid: string, destinations: Set<string | null>) {
  for (const previous of destinations) {
    assertBudget(previous ? blobAt(cwd, previous, baselineFile) : null, blobAt(cwd, oid, baselineFile))
    assertComplexityFile(
      previous ? blobAt(cwd, previous, complexityFile) : null,
      blobAt(cwd, oid, complexityFile),
    )
  }
  const directory = mkdtempSync(join(tmpdir(), 'postroom-push-'))
  console.log(`Checking committed snapshot ${oid.slice(0, 12)} in an isolated directory.`)
  try {
    const archive = execFileSync('git', ['archive', '--format=tar', oid], {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
    })
    const unpack = spawnSync('tar', ['-xf', '-', '-C', directory], {
      input: archive,
      stdio: ['pipe', 'inherit', 'inherit'],
    })
    if (unpack.error) throw unpack.error
    if (unpack.status !== 0) throw new Error('Could not unpack the committed snapshot.')
    // The archive contains no .env. Pass only the database test bootstrap values;
    // globalSetup always creates and drops its own disposable database.
    const envPath = join(cwd, '.env')
    const local = existsSync(envPath) ? parse(readFileSync(envPath, 'utf8')) : {}
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_ADMIN_URL: process.env.DATABASE_ADMIN_URL || local.DATABASE_ADMIN_URL,
      POSTROOM_DATABASE_PASSWORD: process.env.POSTROOM_DATABASE_PASSWORD || local.POSTROOM_DATABASE_PASSWORD,
      CI: 'true',
      POSTROOM_SKIP_HOOK_INSTALL: '1',
      SYNC_ON_START: 'false',
      QUALITY_BASE_REF: '',
      PUBLIC_URL: 'http://localhost:3010',
      IMAP_HOST: '',
      IMAP_USER: '',
      IMAP_PASSWORD: '',
      NEXTCLOUD_URL: '',
      NEXTCLOUD_USER: '',
      NEXTCLOUD_PASSWORD: '',
      MCP_API_TOKEN: '',
    }
    // Git exports repository/index paths to hooks. Those must never make the
    // isolated checks inspect or modify the developer's original checkout.
    const gitVariables = new Set(git(cwd, ['rev-parse', '--local-env-vars']).trim().split('\n'))
    const isolated = Object.fromEntries(Object.entries(env).filter(([name]) => !gitVariables.has(name)))
    command(directory, ['install', '--frozen-lockfile'], isolated)
    command(directory, ['run', 'check'], isolated)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
try {
  const cwd = process.cwd()
  const snapshot = process.argv[2] === '--snapshot' ? process.argv[3] : undefined
  if (snapshot && !/^[\da-f]{40}(?:[\da-f]{24})?$/.test(snapshot)) {
    throw new Error('Invalid snapshot object id.')
  }
  const input = snapshot || process.stdin.isTTY ? '' : await Bun.stdin.text()
  const commits = input.trim()
    ? pushCommits(input)
    : new Map([[snapshot || git(cwd, ['rev-parse', 'HEAD']).trim(), new Set<string | null>([null])]])
  for (const [oid, previous] of commits) checkSnapshot(cwd, oid, previous)
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Pre-push quality checks failed.')
  process.exitCode = 1
}
