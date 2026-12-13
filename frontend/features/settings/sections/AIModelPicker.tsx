// The model picker of AI tagging and Semantic search, ported from the reference's AIModelPicker:
// search, sort and privacy filters over the provider's models, a list to choose from, and the
// chosen model's facts. With no list (a provider that lists nothing) the model ID is typed in.
import { computed, effect, Scroll, signal, untracked, View } from 'nsh'
import { Text } from '../../../ui/text'
import { errorMessage } from '../../../api/errors'
import { fileSize, formatCount } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Badge, Button, Checkbox, Field, Select, TextField } from '../../../ui/controls'
import type { Tone } from '../../../ui/controls'
import { si } from '../icons'
import { byValue, formatPrice, privacyFacts, valueFrontier, withFacts } from '../../../data/aiProviders'
import type { AIProvider, ProviderModel } from '../../../data/aiProviders'
import { focusRing } from '../../../ui/theme'
import { lookClass } from '../../../ui/look'

type Kind = 'chat' | 'decision' | 'embedding'
const LIMIT = 150

const factTone: Record<'success' | 'warning' | 'error' | 'neutral', Tone> = { success: 'success', warning: 'warning', error: 'error', neutral: 'neutral' }

function contextLabel(tokens: number | null | undefined) {
  if (!tokens) return ''
  return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M` : `${Math.round(tokens / 1000)}k`
}
/** A labelled checkbox, the reference's UCheckbox with a label. */
export function CheckRow(props: { label: string; description?: string; checked: boolean; change: (value: boolean) => void; testID?: string; disabled?: boolean }) {
  // The row is the checkbox (one Tab stop, named and described); the box inside only draws it.
  return <View role="checkbox" focusable={!props.disabled} accessibilityLabel={props.label} accessibilityDescription={props.description}
    accessibilityState={{ checked: props.checked, disabled: !!props.disabled }}
    onPress={() => { if (!props.disabled) props.change(!props.checked) }} class={focusRing + ' flex-row items-start gap-2 py-0.5 rounded-[6px]'}>
    <View class="pt-0.5"><Checkbox decorative testID={props.testID} checked={props.checked} disabled={props.disabled} label={props.label} change={value => props.change(value)} /></View>
    <View class="flex-1 gap-0.5">
      <Text class="text-small font-medium text-foreground-strong">{props.label}</Text>
      {props.description ? <Text class="text-meta text-muted-foreground">{props.description}</Text> : null}
    </View>
  </View>
}

export function AIModelPicker(props: {
  provider: AIProvider
  kind: Kind
  /** The Ollama address to list from; ignored for remote providers. */
  baseUrl?: string
  value: string
  change: (value: string) => void
  /** Shown when the provider lists no models of this kind, so one can still be typed in. */
  suggestions?: string[]
  /** Pick the top model when the chosen one is not in the list, e.g. after an engine switch. */
  autoSelect?: boolean
  info?: (model: ProviderModel | null) => void
  testID?: string
}) {
  const { api, queries } = useWorkspace()
  const search = signal('')
  const scored = () => props.kind === 'embedding' || props.kind === 'decision'
  const sort = signal<'name' | 'price' | 'score' | 'value'>(scored() ? 'value' : 'name')
  const filters = signal({ zeroRetention: false, noTraining: true, eu: false, structured: props.kind === 'chat' })
  effect(() => {
    const kind = props.kind
    untracked(() => {
      sort.set(kind === 'embedding' || kind === 'decision' ? 'value' : 'name')
      filters.update(current => ({ ...current, structured: kind === 'chat' }))
    })
  })
  const remote = () => props.provider === 'openai'
  const listQuery = () => ({
    provider: props.provider, kind: props.kind,
    baseUrl: remote() ? undefined : props.baseUrl,
  })
  const key = () => ['ai', 'models', JSON.stringify(listQuery())]
  const list = queries.query(key, () => api.get('/api/ai/models', { query: listQuery() }))
  const refreshing = signal(false)
  const models = computed(() => (list.data()?.models ?? []).map(withFacts))
  const loading = () => refreshing() || list.loading()
  // Memos, so a reload with new models refreshes the rows without rebuilding the list around them.
  const listed = computed(() => models().length > 0)
  const searchable = computed(() => listed() || loading())
  const error = () => list.error() ? errorMessage(list.error(), 'Could not list models.') : list.data()?.error || ''

  /** Re-queries the model list endpoint. */
  async function refreshModels() {
    refreshing.set(true)
    const at = key()
    try {
      const fresh = await api.get('/api/ai/models', { query: listQuery() })
      queries.setData(at, () => fresh)
    } catch (failure) {
      queries.setData<{ models: ProviderModel[]; error?: string | null }>(at, current => ({ models: current?.models ?? [], error: errorMessage(failure, 'Could not list models.') }))
    } finally {
      refreshing.set(false)
    }
  }

  const selected = () => models().find(item => item.id === props.value) ?? null
  effect(() => {
    const value = selected()
    untracked(() => props.info?.(value))
  })

  const cost = (item: ProviderModel) => (item.inputPrice ?? Infinity) * 3 + (item.outputPrice ?? Infinity)
  const matches = () => {
    const words = search().toLowerCase().split(/\s+/).filter(Boolean)
    const f = filters()
    const found = models().filter(item => {
      if (words.some(word => !item.id.toLowerCase().includes(word))) return false
      if (!remote()) return true
      if (f.zeroRetention && item.retains !== false) return false
      if (f.noTraining && item.training === true) return false
      if (f.eu && item.region !== 'eu') return false
      if (f.structured && item.structured === false) return false
      return true
    })
    if (sort() === 'price') return [...found].sort((a, b) => cost(a) - cost(b))
    if (sort() === 'score') return [...found].sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || cost(a) - cost(b))
    if (sort() === 'value') return byValue(found)
    return found
  }
  const frontier = () => valueFrontier(matches())
  // Only after an engine or address switch: opening Settings never changes a saved model.
  const openedWith = JSON.stringify(key())
  effect(() => {
    const found = models()
    const current = JSON.stringify(key())
    untracked(() => {
      if (current === openedWith || !props.autoSelect || !found.length) return
      if (found.some(item => item.id === props.value)) return
      const first = matches()[0] ?? found[0]
      if (first) props.change(first.id)
    })
  })
  const knowsPrivacy = () => models().some(item => item.retains != null)
  const setFilter = (name: 'zeroRetention' | 'noTraining' | 'eu' | 'structured', value: boolean) => filters.set({ ...filters(), [name]: value })

  return <View testID={props.testID} class="gap-2.5 min-w-0">
    {searchable() ? <View class="flex-row flex-wrap gap-1.5">
      <TextField class="flex-1 min-w-[180px]" icon={si.search} value={search()} change={value => search.set(value)}
        placeholder={remote() ? 'Search models, e.g. gemini flash' : 'Search installed models'} accessibilityLabel="Search models" />
      {remote() ? <Select label="Sort models" class="w-[160px]" value={sort()} change={value => sort.set(value as 'name')}
        items={[{ label: 'By name', value: 'name' }, { label: 'Cheapest first', value: 'price' },
          ...(scored() ? [{ label: 'Best score', value: 'score' }, { label: 'Best value', value: 'value' }] : [])]} /> : null}
      <Button icon={si['refresh-cw']} variant="ghost" tone="neutral" loading={loading()} accessibilityLabel="Refresh model list" press={() => void refreshModels()} />
    </View> : null}
    {remote() && knowsPrivacy() ? <View class="flex-row flex-wrap gap-x-[18px] gap-y-2">
      <CheckRow label="Zero data retention" checked={filters().zeroRetention} change={v => setFilter('zeroRetention', v)} />
      <CheckRow label="Never trains on data" checked={filters().noTraining} change={v => setFilter('noTraining', v)} />
      <CheckRow label="EU only" checked={filters().eu} change={v => setFilter('eu', v)} />
      {props.kind === 'chat' ? <CheckRow label="Structured output" checked={filters().structured} change={v => setFilter('structured', v)} /> : null}
    </View> : null}

    {error() ? <Alert title={error()} tone="error" /> : null}

    {listed() ? <>
      <Text class="text-meta text-muted-foreground">
        {`${formatCount(matches().length)} of ${formatCount(models().length)} models`
          + (matches().length > LIMIT ? ` · showing the first ${LIMIT}, search to narrow` : '')}
      </Text>
      <View class={lookClass("rounded-card border border-border overflow-hidden")}>
        <Scroll class="max-h-[300px]">
          <View role="list" accessibilityLabel={`${props.kind} models`}>
            {matches().slice(0, LIMIT).map((item, i) => <View role="button" focusable testID={'model-' + item.id}
              accessibilityLabel={item.id} accessibilityState={{ selected: item.id === props.value }}
              onPress={() => props.change(item.id)}
              class={focusRing + ' ' + ('gap-1 px-3 py-2 ' + (i ? 'border-t border-border ' : '')
                + (item.id === props.value ? 'bg-primary/12 border-l-[3px] border-l-primary' : 'hover:bg-muted'))}>
              <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1">
                <Text class="flex-1 min-w-0 font-mono text-small text-foreground-strong truncate">{item.id}</Text>
                <View class="flex-row flex-wrap justify-end gap-1">
                  {remote() ? <>
                    {frontier().has(item) ? <Badge label="Best value" tone="primary" variant="solid" /> : null}
                    {item.score ? <Badge label={`${item.benchmark} ${item.score.toFixed(1)}`} tone="primary" /> : null}
                    {privacyFacts(item).map(fact => <Badge label={fact.label} tone={factTone[fact.tone]} />)}
                  </> : <Text class="text-meta text-muted-foreground">{[item.parameters, item.size ? fileSize(item.size) : ''].filter(Boolean).join(' · ')}</Text>}
                </View>
              </View>
              {remote() ? <Text class="text-meta text-muted-foreground tabular-nums">
                {(props.kind === 'chat' ? `${formatPrice(item.inputPrice)} in · ${formatPrice(item.outputPrice)} out` : `${formatPrice(item.inputPrice)} per million input tokens`)
                  + (item.context ? ` · ${contextLabel(item.context)}` : '')
                  + (item.dimensions ? ` · ${formatCount(item.dimensions)} dimensions` : '')}
              </Text> : null}
            </View>)}
            {matches().length ? null : <Text class="p-4 text-small text-muted-foreground">No model matches these filters.</Text>}
          </View>
        </Scroll>
      </View>
    </> : !loading() ? <Field label="Model ID" description={props.suggestions?.length
      ? `This provider does not list ${props.kind} models. Enter one, for example ${props.suggestions[0]}.`
      : 'Enter the model ID exactly as the provider names it.'}>
      <TextField value={props.value} change={value => props.change(value)} accessibilityLabel="Model ID" testID={props.testID ? props.testID + '-id' : undefined} />
    </Field> : null}

    {selected() ? <View class={lookClass("gap-1.5 rounded-card bg-muted px-3.5 py-3")}>
      <View class="flex-row flex-wrap items-baseline gap-x-3 gap-y-1">
        <Text class="font-mono text-small font-semibold text-foreground-strong">{selected()!.id}</Text>
        {remote() ? <Text class="text-small text-muted-foreground">{props.kind === 'chat'
          ? `${formatPrice(selected()!.inputPrice)} input · ${formatPrice(selected()!.outputPrice)} output per million tokens`
          : `${formatPrice(selected()!.inputPrice)} per million input tokens`}</Text> : null}
      </View>
      {selected()!.description ? <Text class="text-small text-muted-foreground">{selected()!.description}</Text> : null}
      {scored() && remote() ? <Text class="text-small text-muted-foreground">
        {(selected()!.score && selected()!.benchmark === 'MMTEB'
          ? `Scores ${selected()!.score!.toFixed(2)} on multilingual MTEB (MMTEB), as published by its authors.`
          : selected()!.score
            ? `${selected()!.score!.toFixed(1)}% accurate on Banking77 intent classification in Requesty's decision model benchmark.`
            : 'No published benchmark score is on file for this model.')
          + (selected()!.dimensions ? ` Native vectors have ${formatCount(selected()!.dimensions!)} dimensions.` : '')}
      </Text> : null}
      {remote() ? <View class="flex-row flex-wrap gap-x-[18px] gap-y-1">
        <Text class="text-small text-foreground">{'Data retention: ' + (selected()!.retains == null ? 'not published'
          : selected()!.retains ? selected()!.retentionDays ? `kept ${selected()!.retentionDays} days` : 'retained' : 'none (zero data retention)')}</Text>
        <Text class="text-small text-foreground">{'Training: ' + (selected()!.training == null ? 'not published' : selected()!.training ? 'uses your data' : 'never')}</Text>
        {selected()!.region ? <Text class="text-small text-foreground">{'Region: ' + selected()!.region!.toUpperCase()}</Text> : null}
      </View> : null}
      {selected()!.privacy ? <Text class="text-meta text-muted-foreground">{selected()!.privacy}</Text> : null}
    </View> : props.value && models().length
      ? <Text class="text-meta text-muted-foreground">{`${props.value} is not in this provider's list. Pick a model above or check the ID.`}</Text>
      : null}
  </View>
}
