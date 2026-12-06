// Explicit setup command for the models used by the local comparison.
// Aliases reuse existing weight blobs and cap context for the 6 GB deployment target.
export {}
const models = [
  { source: 'nimble-v3:9b-q4_K_M', alias: 'postroom-nimble:4k' },
  { source: 'kev:4b-q4_K_M', alias: 'postroom-kev:4k' },
  { source: 'd3:2b-q8_0', alias: 'postroom-d3:4k' },
  { source: 'd1:3b-q8_0', alias: 'postroom-d1:4k' },
  { source: 'qwen3-embedding:0.6b', alias: 'postroom-embedding:4k' },
]
const requested = process.argv.slice(2)
const selected = requested.length
  ? models.filter(model => requested.includes(model.alias) || requested.includes(model.source))
  : models
if (!selected.length) {
  throw new Error(
    'No matching model. Pass a source model name or Postroom alias, or omit arguments for all comparison models.',
  )
}
const url = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'
for (const model of selected) {
  console.log(JSON.stringify({ model: model.source, status: 'ensuring downloaded' }))
  for (const [path, body] of [
    ['/api/pull', { model: model.source, stream: false }],
    ['/api/create', { from: model.source, model: model.alias, parameters: { num_ctx: 4096 }, stream: false }],
  ] as const) {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const result = (await response.json()) as { error?: string }
    if (!response.ok || result.error) throw new Error(`${model.source}: ${result.error || response.status}`)
  }
  console.log(JSON.stringify({ model: model.alias, status: 'ready', context: 4096 }))
}
