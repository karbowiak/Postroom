import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, openSync, closeSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const productionEntry = resolve(root, '.output/server/index.mjs')
const devEntry = resolve(root, 'node_modules/nuxt/bin/nuxt.mjs')
const production = process.argv.includes('--production')
const entry = production ? productionEntry : devEntry
const pidFile = resolve(root, '.data/server.pid')
mkdirSync(resolve(root, '.data'), { recursive: true, mode: 0o700 })
let pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0
let running = false
let runningMode = ''
if (Number.isInteger(pid) && pid > 1) {
  try {
    const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
    running = command.includes(productionEntry) || command.includes(devEntry)
    runningMode = command.includes(devEntry) ? 'development' : 'production'
  } catch {
    /* stale PID */
  }
}
const action = process.argv[2] || 'status'
if (action === 'stop') {
  if (running) {
    process.kill(pid, 'SIGTERM')
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0)
      } catch {
        running = false
        break
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
    if (running) {
      throw new Error(`Postroom (PID ${pid}) is still shutting down; retry status before restarting.`)
    }
    console.log(`Stopped Postroom (PID ${pid}).`)
  } else {
    console.log('Postroom is not running under this launcher.')
  }
  if (existsSync(pidFile)) unlinkSync(pidFile)
} else if (action === 'start') {
  if (running) {
    console.log(`Postroom is already running in ${runningMode} mode (PID ${pid}).`)
  } else {
    if (!process.versions.bun) throw new Error('Run the server launcher with Bun: bun run server:start')
    if (!existsSync(entry)) throw new Error(production ? 'Run bun run build first' : 'Run bun install first')
    const logPath = production ? '.data/server.log' : '.data/dev.log'
    const log = openSync(resolve(root, logPath), 'a', 0o600)
    const args = [
      '--bun',
      '--env-file=' + resolve(root, '.env'),
      entry,
      ...(production ? [] : ['dev', '--host', '127.0.0.1', '--port', '3010']),
    ]
    const child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: ['ignore', log, log] })
    child.unref()
    closeSync(log)
    writeFileSync(pidFile, String(child.pid), { mode: 0o600 })
    console.log(
      `Started Postroom in ${production ? 'production' : 'development'} mode (PID ${child.pid}). Log: ${logPath}`,
    )
  }
} else if (action === 'status') {
  console.log(
    running
      ? `Postroom is running in ${runningMode} mode (PID ${pid}).`
      : 'Postroom is not running under this launcher.',
  )
} else {
  throw new Error('Use start, stop or status')
}
