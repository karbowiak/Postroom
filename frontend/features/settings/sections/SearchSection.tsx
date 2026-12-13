// Semantic search, ported from the reference's EmbeddingSettings: where embeddings are made, the
// model and its vector size, and a confirmed rebuild when a change makes old vectors useless.
import { effect, signal, untracked, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { loadFailed } from '../../../state/query'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Button, Select, Switch, TextField } from '../../../ui/controls'
import { Icon } from '../../../ui/primitives'
import { tokenColor } from '../../../ui/theme'
import { si } from '../icons'
import { Disclosure, LoadError, Note, RowActions, SettingsGroup, SettingsRow, useDraft, useSettingsAction } from '../kit'
import { Rows } from './rows'
import { AIModelPicker, CheckRow } from './AIModelPicker'
import { useAiConnection } from './AIProviderSection'
import { AIProviderRows } from './AIProviderRows'
import type { ProviderModel } from '../../../data/aiProviders'
import { formatCount, plural } from '../../../data/format'
import { lookClass } from '../../../ui/look'

type Settings = Schemas['EmbeddingSettings']
const fallback: Settings = {
  enabled: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'postroom-embedding:4k', dimensions: 1024,
  batchSize: 16, concurrency: 1, queryPrefix: 'Instruct: Given a search query, retrieve relevant emails.\nQuery: ', passagePrefix: '',
}
const remoteModels = ['openai/text-embedding-3-small', 'openai/text-embedding-3-large']
const rebuildKeys = ['provider', 'model', 'dimensions', 'queryPrefix', 'passagePrefix'] as const
/** Sizes embedding models commonly produce or can be shortened to. */
const commonDimensions = [256, 384, 512, 768, 1024, 1536, 2048, 2560, 3072, 4096]
const CUSTOM = 'custom'

export function SearchSection() {
  const { api, queries, toasts } = useWorkspace()
  const query = queries.query(() => ['configuration', 'ai', 'embeddings'], () => api.get('/api/configuration/ai/embeddings'))
  const embedStatus = queries.query(() => ['ai', 'embeddings', 'status'], () => api.get('/api/ai/embeddings/status'))
  const connection = useAiConnection()
  const { draft, set, changed, prior, reset } = useDraft<Settings>(() => query.data(), fallback)
  const { busy, error, act } = useSettingsAction()
  const needsRebuild = () => rebuildKeys.some(key => draft()[key] !== prior()[key])
  const remote = () => draft().provider === 'openai'
  const confirmed = signal(false)
  let rebuilding = false
  effect(() => {
    const value = needsRebuild()
    if (value !== rebuilding) { rebuilding = value; untracked(() => confirmed.set(false)) }
  })
  const corpus = () => embedStatus.data()?.corpus ?? { chunks: 0, tokens: 0 }
  const info = signal<ProviderModel | null>(null)
  /** Throughput from the last requests, assuming time per chunk holds as batches grow. */
  const pace = () => {
    const recent = embedStatus.data()?.pace
    if (!recent?.samples || !recent.msPerRequest || !recent.itemsPerRequest) return null
    const msPerChunk = recent.msPerRequest / recent.itemsPerRequest
    const perMinute = Math.round((55_000 / msPerChunk) * (draft().concurrency ?? 1))
    const minutes = recent.queued / Math.max(perMinute, 1)
    const eta = minutes < 90 ? `${Math.max(1, Math.round(minutes))} min` : `${(minutes / 60).toFixed(minutes < 600 ? 1 : 0)} h`
    return { msPerChunk, perMinute, queued: recent.queued, eta }
  }
  const rebuildCost = () => remote() && info()?.inputPrice != null ? (corpus().tokens * info()!.inputPrice!) / 1e6 : null

  const save = () => act('save', async () => {
    if (dimensionsError()) throw new Error(dimensionsError())
    const rebuildingNow = needsRebuild()
    const saved = await api.patch('/api/configuration/ai/embeddings', { body: { ...draft() } })
    reset(saved)
    await Promise.all([
      queries.invalidate(['configuration', 'ai', 'embeddings']),
      queries.invalidate(['ai', 'embeddings', 'status']),
      queries.invalidate(['status']),
    ])
    toasts.notify({
      title: rebuildingNow ? 'Vector index reset' : 'Embedding settings saved',
      tone: 'success',
    })
  }, 'Could not verify the embedding model. Check the provider and try again.')

  /** The reference's input bounds (min 32, max 4096). */
  const dimensionsError = () => draft().dimensions >= 32 && draft().dimensions <= 4096 ? '' : 'Use between 32 and 4,096 dimensions.'
  const tooMany = () => info()?.dimensions && draft().dimensions > info()!.dimensions!
  const customDimensions = signal(false)
  effect(() => { const value = query.data()?.dimensions; if (value && !commonDimensions.includes(value)) untracked(() => customDimensions.set(true)) })
  /** Common sizes up to the model's maximum when it is known, with Custom for anything else. */
  const dimensionItems = () => [
    ...commonDimensions.filter(value => !info()?.dimensions || value <= info()!.dimensions!).map(value => ({ label: `${formatCount(value)} dimensions`, value: String(value) })),
    { label: 'Custom…', value: CUSTOM },
  ]

  // A refetch must not rebuild the form (and reset the model picker) unless loading failed.
  const failed = loadFailed(query)
  return <View testID="settings-section-search" class="gap-4">
    {failed()
      ? <LoadError title="Embedding settings could not be loaded" error={query.error()} retry={() => void query.refetch()} />
      : <SettingsGroup title="Semantic search" titleHidden padded testID="embedding-settings"
        description="Generate embeddings through local Ollama or your AI provider. These use a separate model from classification.">
        <Rows>
          <SettingsRow title="Generate embeddings in the background" toggle={() => set({ enabled: !draft().enabled })}>
            <Switch testID="embeddings-enabled" label="Generate embeddings in the background" checked={draft().enabled} change={value => set({ enabled: value })} />
          </SettingsRow>
          <AIProviderRows provider={draft().provider ?? 'ollama'} baseUrl={draft().baseUrl} connection={connection.data()}
            onChange={patch => set(patch)} />
          <SettingsRow title="Vector dimensions" description="Must be supported by the selected model. Smaller vectors search faster and use less space."
            error={dimensionsError() || undefined}>
            <Select testID="embedding-dimensions-size" label="Vector dimensions" class="w-[320px] max-w-full" value={customDimensions() ? CUSTOM : String(draft().dimensions)}
              items={dimensionItems()} change={value => {
                customDimensions.set(value === CUSTOM)
                if (value !== CUSTOM) set({ dimensions: Number(value) })
              }} />
          </SettingsRow>
          {customDimensions() ? <SettingsRow title="Custom dimensions" description="Between 32 and 4,096.">
            <TextField class="w-[320px] max-w-full" testID="embedding-dimensions" accessibilityLabel="Custom dimensions" value={String(draft().dimensions)}
              change={value => { const n = Number(value.replace(/\D/g, '')); set({ dimensions: Number.isFinite(n) ? n : 0 }) }} />
          </SettingsRow> : null}
          <SettingsRow title="Batch size" description="Chunks sent in one request.">
            <Select label="Batch size" class="w-[320px] max-w-full" value={String(draft().batchSize)} change={value => set({ batchSize: Number(value) })}
              items={[1, 4, 8, 16, 32, 64, 128].map(value => ({ label: String(value), value: String(value) }))} />
          </SettingsRow>
          <SettingsRow title="Parallel requests" description={remote() ? 'Requests in flight at once. Raise until the provider rate-limits you.' : 'Local Ollama is usually fastest at 1.'}>
            <Select label="Parallel requests" class="w-[320px] max-w-full" value={String(draft().concurrency ?? 1)} change={value => set({ concurrency: Number(value) })}
              items={[1, 2, 3, 4, 6, 8, 12, 16].map(value => ({ label: String(value), value: String(value) }))} />
          </SettingsRow>
          {pace() ? <Note class="py-2">{`Recent pace: about ${pace()!.msPerChunk.toFixed(0)} ms per chunk. At ${draft().batchSize} per request and ${draft().concurrency ?? 1} at once, that is roughly ${formatCount(pace()!.perMinute)} chunks a minute`
            + (pace()!.queued ? ` · ${formatCount(pace()!.queued)} waiting, about ${pace()!.eta} to go` : '') + '. An estimate: providers slow down or rate-limit under load.'}</Note> : null}
          <SettingsRow stacked title="Embedding model">
            <AIModelPicker testID="embedding-model-picker" provider={draft().provider ?? 'ollama'} kind="embedding" baseUrl={draft().baseUrl}
              suggestions={remote() ? remoteModels : []} value={draft().model} change={value => set({ model: value })} info={value => info.set(value)} />
          </SettingsRow>
          {tooMany() ? <Alert class="mb-3" tone="warning" title={`${info()!.id} produces at most ${formatCount(info()!.dimensions!)} dimensions`}
            description="Lower Vector dimensions to match, or saving will fail the model test."
            actions={<Button size="sm" variant="soft" tone="warning" label={`Use ${info()!.dimensions}`} press={() => set({ dimensions: info()!.dimensions! })} />} /> : null}
          <Disclosure label="Retrieval instructions" class="gap-1">
            <SettingsRow stacked title="Query prefix" description="Qwen3 uses an instruction on queries only.">
              <TextField multiline accessibilityLabel="Query prefix" value={draft().queryPrefix} change={value => set({ queryPrefix: value.slice(0, 500) })} />
            </SettingsRow>
            <SettingsRow stacked title="Document prefix">
              <TextField multiline accessibilityLabel="Document prefix" value={draft().passagePrefix} change={value => set({ passagePrefix: value.slice(0, 500) })} />
            </SettingsRow>
          </Disclosure>
          {needsRebuild() ? <View role="alert" testID="embedding-rebuild" class={lookClass("gap-2.5 rounded-card border-2 border-c-red bg-c-red/10 px-[18px] py-4 mb-3")}>
            <View class="flex-row items-center gap-2.5">
              <Icon src={si['triangle-alert']} size={22} color={tokenColor('c-red')} />
              <Text class="flex-1 text-heading font-semibold text-c-red">Saving deletes every embedding and builds them again</Text>
            </View>
            <Text class="text-small leading-[1.55] text-foreground">
              {`Vectors from different models (or dimensions, or prefixes) cannot be compared, so the whole vector index is wiped. All ${formatCount(corpus().chunks)} mail chunks, about ${formatCount(corpus().tokens)} tokens, are queued again`
                + (remote() ? ` and sent to ${connection.data()?.host || 'your AI provider'}, which bills for them` + (rebuildCost() !== null ? ` (roughly $${rebuildCost()!.toFixed(rebuildCost()! < 1 ? 3 : 2)} at this model's price)` : '') : '') + '.'}
            </Text>
            <Text class="text-small leading-[1.55] text-foreground">Semantic search returns partial results until the rebuild finishes. Keyword search, cached mail, tags, calendars and contacts are untouched. Switching back later means rebuilding again.</Text>
            <CheckRow testID="embedding-confirm" label="I understand that all embeddings will be deleted" checked={confirmed()} change={value => confirmed.set(value)} />
          </View> : null}
          {error() ? <Alert title={error()} tone="error" class="mb-3" /> : null}
          <RowActions>
            <View class="flex-1 flex-row flex-wrap items-center gap-2">
              <Button testID="embedding-save" tone={needsRebuild() ? 'error' : 'primary'} loading={!!busy()} disabled={!changed() || !!dimensionsError() || (needsRebuild() && !confirmed())}
                label={needsRebuild() ? 'Delete embeddings & rebuild' : 'Save embedding settings'} press={() => void save()} />
              <Note>The model and dimensions are tested before saving.</Note>
            </View>
          </RowActions>
        </Rows>
      </SettingsGroup>}
  </View>
}
