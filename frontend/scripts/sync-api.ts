// Regenerates api/openapi.json, api/schema.ts and api/source.json from a disposable backend server,
// the way the backend acceptance suite starts one.
// Run from frontend/ after building the backend: bun scripts/sync-api.ts [path/to/postroom-server]
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const generator = 'openapi-typescript@7.13.0'
const root = new URL('..', import.meta.url).pathname
const binary = process.argv[2] ?? join(root, '../backend/target/debug/postroom-server')
const dataDir = mkdtempSync(join(tmpdir(), 'postroom-openapi-'))
// Keep host configuration (public URL, auth, provider settings) out of the spec run.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('POSTROOM_')))
const server = spawn(binary, ['--data-dir', dataDir, 'serve', '--bind', '127.0.0.1', '--port', '0'], { env })

try {
  const base = await new Promise<string>((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error('server never announced its port\n' + output)), 15_000)
    const read = (chunk: Buffer) => {
      output += chunk
      const match = output.match(/HTTP listening on (http:\/\/127\.0\.0\.1:\d+)/)
      if (match) { clearTimeout(timer); resolve(match[1]!) }
    }
    server.stdout.on('data', read)
    server.stderr.on('data', read)
    server.on('exit', () => reject(new Error('server exited\n' + output)))
  })
  const spec = await (await fetch(base + '/openapi.json')).json()
  writeFileSync(join(root, 'api/openapi.json'), JSON.stringify(spec, null, 2) + '\n')

  // openapi-typescript treats a property with a default as always present. That holds for responses,
  // which the server always fills, but a request may leave such a field out. Strip defaults from the
  // schemas only requests and parameters use, so those fields stay optional in the types.
  const schemas = spec.components?.schemas ?? {}
  const refs = (node: unknown, into: Set<string>) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(n => refs(n, into)); return }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === '$ref' && typeof value === 'string' && value.startsWith('#/components/schemas/')) {
        const name = value.slice('#/components/schemas/'.length)
        if (!into.has(name)) { into.add(name); refs(schemas[name], into) }
      } else refs(value, into)
    }
  }
  const requested = new Set<string>()
  const answered = new Set<string>()
  for (const item of Object.values(spec.paths ?? {}) as Record<string, any>[]) {
    for (const operation of Object.values(item)) {
      if (!operation || typeof operation !== 'object') continue
      refs(operation.requestBody, requested)
      refs(operation.parameters, requested)
      refs(operation.responses, answered)
    }
  }
  const stripDefaults = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(stripDefaults); return }
    const obj = node as Record<string, unknown>
    delete obj.default
    for (const [key, value] of Object.entries(obj)) if (key !== '$ref') stripDefaults(value)
  }
  const generatorSpec = structuredClone(spec)
  for (const name of requested) if (!answered.has(name)) stripDefaults(generatorSpec.components.schemas[name])
  for (const item of Object.values(generatorSpec.paths ?? {}) as Record<string, any>[]) {
    for (const operation of Object.values(item)) {
      if (!operation || typeof operation !== 'object') continue
      for (const parameter of operation.parameters ?? []) stripDefaults(parameter.schema)
      for (const content of Object.values(operation.requestBody?.content ?? {}) as { schema?: unknown }[]) {
        if (content.schema && !(content.schema as { $ref?: string }).$ref) stripDefaults(content.schema)
      }
    }
  }
  const specPath = join(dataDir, 'openapi.json')
  writeFileSync(specPath, JSON.stringify(generatorSpec))

  const generated = spawnSync('bunx', [generator, specPath, '-o', join(root, 'api/schema.ts')], { stdio: 'inherit' })
  if (generated.status !== 0) throw new Error(`${generator} failed`)
  // The generated recursive JSON-value aliases do not type check; any JSON value is `unknown`.
  const schema = readFileSync(join(root, 'api/schema.ts'), 'utf8').replace(
    /        ProtocolValue: boolean \| number \| string \| components\["schemas"\]\["NullableProtocolValue"\]\[\] \| \{\n            \[key: string\]: components\["schemas"\]\["NullableProtocolValue"\];\n        \};/,
    '        /** Any JSON value. Patched by scripts/sync-api.ts: the generated recursive alias does not type check. */\n        ProtocolValue: unknown;',
  )
  writeFileSync(join(root, 'api/schema.ts'), schema)

  const git = (...args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }).stdout.trim()
  const source = {
    backendCommit: git('rev-parse', 'HEAD'),
    backendDirty: git('status', '--porcelain', '--', '../backend') !== '',
    apiVersion: spec.info?.version,
    generator,
    generatedAt: new Date().toISOString(),
  }
  writeFileSync(join(root, 'api/source.json'), JSON.stringify(source, null, 2) + '\n')
  console.log(`Wrote the contract from backend ${source.backendCommit}${source.backendDirty ? ' (with uncommitted backend changes)' : ''}`)
} finally {
  server.kill()
  rmSync(dataDir, { recursive: true, force: true })
}
