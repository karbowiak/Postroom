// AI tagging, ported from the reference's AISettings: how tags are applied (autosaved), the model
// (saved and tested on demand) and the classification queue. Inbox highlights have their own tab
// (HighlightsSection). ClassifierResponse has no queue counts or recent jobs.
import { signal, Scroll, View, computed } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { loadFailed } from '../../../state/query'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Button, Select, Switch } from '../../../ui/controls'
import { Icon } from '../../../ui/primitives'
import { tagTone, tokenColor } from '../../../ui/theme'
import { si } from '../icons'
import { Disclosure, LoadError, Note, RowActions, SettingsGroup, SettingsRow, useAutosave, useDraft, useSettingsAction } from '../kit'
import { Rows } from './rows'
import { AIModelPicker } from './AIModelPicker'
import { useAiConnection } from './AIProviderSection'
import { AIProviderRows } from './AIProviderRows'
import { readableCharacters } from '../../../data/aiProviders'
import type { ProviderModel } from '../../../data/aiProviders'
import { formatCount, plural } from '../../../data/format'
import { lookClass } from '../../../ui/look'

type Settings = Schemas['ClassifierSettings']
const fallback: Settings = {
  enabled: false, engine: 'chat', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'postroom-d3:4k', autoApply: false,
  threshold: 0.9, maxCharacters: 6000, senderMemory: true, senderMemoryMin: 3,
}
const ruleKeys = ['enabled', 'autoApply', 'threshold', 'senderMemory', 'senderMemoryMin'] as const
const modelKeys = ['provider', 'engine', 'baseUrl', 'model', 'maxCharacters'] as const
type Rules = Pick<Settings, (typeof ruleKeys)[number]>
type ModelDraft = Pick<Settings, (typeof modelKeys)[number]> & { engine: Schemas['Engine'] }
/** Settings saved before engines were stored are chat settings. */
const withEngine = (value: Settings): ModelDraft => ({ ...pick(value, modelKeys), engine: value.engine ?? 'chat' })
const pick = <K extends keyof Settings>(value: Settings, keys: readonly K[]) => Object.fromEntries(keys.map(key => [key, value[key]])) as Pick<Settings, K>

function LearnedSenders(props: { senders: Schemas['SenderHistory'][] }) {
  return <Disclosure label={`${props.senders.length} learned sender rules`}>
    <Scroll testID="learned-senders" class="max-h-[260px]" contentClass="gap-0.5">
      {props.senders.map(rule => {
        const hue = tagTone(rule.color)
        return <View class="flex-row items-center gap-2 min-h-[30px]">
          <Text class="flex-1 min-w-0 font-mono text-meta text-foreground truncate">{rule.address}</Text>
          <Icon src={rule.rule === 'apply' ? si['arrow-right'] : si.ban} size={13} />
          <View class={`rounded-[6px] border px-1.5 h-5 justify-center bg-${hue}/10 border-${hue}/40`}>
            <Text class={`text-meta font-medium text-${hue} ${rule.rule === 'block' ? 'line-through' : ''}`}>{rule.tag}</Text>
          </View>
          <Text class="w-[80px] text-meta text-muted-foreground">{rule.rule === 'apply' ? `kept ${rule.yes}×` : `removed ${rule.no}×`}</Text>
        </View>
      })}
    </Scroll>
  </Disclosure>
}

export function AITaggingSection() {
  const { api, queries, toasts, status } = useWorkspace()
  const settings = queries.query(() => ['configuration', 'ai', 'tagging'], () => api.get('/api/configuration/ai/tagging'))
  const taggingStatus = queries.query(() => ['ai', 'tagging', 'status'], () => api.get('/api/ai/tagging/status'))
  const connection = useAiConnection()
  const tags = useWorkspace().shared.tags()
  const learned = queries.query(() => ['settings', 'sender-memory'], () => api.get('/api/ai/sender-memory'))
  const stored = computed<Settings>(() => settings.data() ?? fallback)

  // Every group writes the same settings row: each save merges into the latest stored value.
  let pendingSave: Promise<unknown> = Promise.resolve()
  function saveSettings(changes: Partial<Settings>) {
    const saving = pendingSave.then(async () => {
      const result = await api.patch('/api/configuration/ai/tagging', { body: changes })
      queries.setData(['configuration', 'ai', 'tagging'], () => result)
      return result
    })
    pendingSave = saving.catch(() => undefined)
    return saving
  }

  const rules = useAutosave<Rules>(() => settings.data() ? pick(stored(), ruleKeys) : undefined, {
    save: async value => pick(await saveSettings(value), ruleKeys),
    fallback: 'Could not save tagging settings. Try again.',
  })
  const rule = () => rules.draft() ?? pick(stored(), ruleKeys)

  const { draft, changed: dirty, prior, reset } = useDraft<ModelDraft>(
    () => settings.data() ? withEngine(stored()) : null,
    withEngine(stored()),
  )
  const model = () => draft()
  const setDraft = (changes: Partial<ModelDraft>) => {
    const next = { ...model(), ...changes }
    // Decision models are the default after a provider switch, as in the reference.
    if (changes.provider && changes.provider !== model().provider) next.engine = 'decision'
    if (changes.provider === 'ollama' && next.maxCharacters > 12_000) next.maxCharacters = 12_000
    draft.set(next)
  }
  const switching = () => prior().provider !== model().provider || prior().model !== model().model || prior().engine !== model().engine
  const remote = () => model().provider === 'openai'
  const info = signal<ProviderModel | null>(null)
  const { busy, error, act } = useSettingsAction()
  const testResult = signal('')
  const batch = signal('25')

  const textLimits = () => [...new Set([3000, 6000, 12_000, ...(remote() ? [24_000, 48_000, 96_000, 200_000] : []), model().maxCharacters])]
    .sort((a, b) => a - b).map(value => ({ label: `${formatCount(value)} characters`, value: String(value) }))
  const capacity = () => {
    const context = info()?.context
    if (!remote() || !context) return null
    const count = tags.data()?.length ?? 0
    return { model: info()!.id, context, tags: count, characters: readableCharacters(context, count) }
  }
  const estimate = () => {
    const price = info()?.inputPrice
    if (!remote() || price == null) return null
    const input = (model().maxCharacters + 2500) / 4
    const perMessage = (input * price + 200 * (info()?.outputPrice ?? 0)) / 1e6
    return { perThousand: perMessage * 1000, input: Math.round(input) }
  }

  const save = () => act('save', async () => {
    const result = await saveSettings(model())
    reset(withEngine(result))
    testResult.set('')
    toasts.notify({ title: 'Model saved', tone: 'success' })
  }, 'Could not save AI settings. Try again.')
  const test = () => act('test', async () => {
    testResult.set('')
    const result = await api.post('/api/ai/test', { body: { ...stored(), ...rule(), ...model() } })
    const count = result.tags.length
    testResult.set(`Connected. A synthetic order confirmation returned ${count} tag suggestion${count === 1 ? '' : 's'}.`)
  }, 'The test failed. Check the provider and selected model.')
  const queue = () => act('queue', async () => {
    const result = await api.post('/api/ai/tagging/queue', { body: { recent: Number(batch()) } })
    toasts.notify({ title: `${result.queued} messages queued for classification`, tone: 'success' })
    await taggingStatus.refetch()
  }, 'Could not queue messages. Try again.')

  // Failed tagging jobs come from the work overview Activity reads (GET /api/ai/work), under the same key.
  const work = queries.query(() => ['activity', 'work'], () => api.get('/api/ai/work'), { staleTime: 15_000 })
  const failedJobs = () => (work.data() ?? []).filter(item => item.kind === 'classify').reduce((n, item) => n + item.failed, 0)
  const retryFailed = () => act('retry', async () => {
    const { retried } = await api.post('/api/ai/work/retry', { body: { kind: 'classify' } })
    await Promise.all([queries.invalidate(['activity']), queries.invalidate(['status']), taggingStatus.refetch()])
    toasts.notify({ title: retried ? `${plural(retried, 'message')} queued for AI tagging again` : 'Nothing could be retried', tone: retried ? 'success' : 'info' })
  }, 'Could not retry AI tagging.')

  const waiting = () => (status.data()?.queue ?? []).filter(q => q.state === 'queued' || q.state === 'retry').reduce((n, q) => n + q.count, 0)
  const running = () => (status.data()?.queue ?? []).filter(q => q.state === 'running').reduce((n, q) => n + q.count, 0)

  // A refetch must not rebuild the tab (and reset the model picker) unless loading failed.
  const failed = loadFailed(settings)
  const loaded = computed(() => !!settings.data())
  return <View testID="settings-section-aitagging" class="gap-4">
    {failed()
      ? <LoadError title="AI settings could not be loaded" error={settings.error()} retry={() => void settings.refetch()} />
      : <>
        <SettingsGroup title="Tagging" description="Suggest tags with a model in local Ollama or through your AI provider." autosave={rules} testID="ai-rules">
          <SettingsRow title="Classify newly indexed mail" description="Existing mail is processed only when you queue it below."
            toggle={() => { if (rules.draft()) rules.change({ enabled: !rule().enabled }) }}>
            <Switch testID="ai-enabled" label="Classify newly indexed mail" disabled={!rules.draft()} checked={rule().enabled} change={value => rules.change({ enabled: value })} />
          </SettingsRow>
          <SettingsRow title="Automatically apply matching tags" description="When off, every suggestion waits in Needs review. Your manual decisions always take priority."
            toggle={() => { if (rules.draft()) rules.change({ autoApply: !rule().autoApply }) }}>
            <Switch testID="ai-auto-apply" label="Automatically apply matching tags" disabled={!rules.draft()} checked={rule().autoApply} change={value => rules.change({ autoApply: value })} />
          </SettingsRow>
          {rule().autoApply ? <SettingsRow title="Minimum model score" description="Model estimates need checking against your mail; this is not a measured accuracy rate.">
            <Select label="Minimum model score" class="w-[200px]" value={String(rule().threshold)}
              items={[0.8, 0.9, 0.95, 0.99].map(value => ({ label: `${Math.round(value * 100)}%`, value: String(value) }))}
              change={value => rules.change({ threshold: Number(value) })} />
          </SettingsRow> : null}
          <SettingsRow title="Learn from your tagging, per sender"
            description="When you keep giving a sender's mail the same tag, new mail from that address gets it straight away, without asking the model. Tags you keep removing for a sender are never suggested for it again."
            toggle={() => { if (rules.draft()) rules.change({ senderMemory: !rule().senderMemory }) }}>
            <Switch label="Learn from your tagging, per sender" disabled={!rules.draft()} checked={!!rule().senderMemory} change={value => rules.change({ senderMemory: value })} />
          </SettingsRow>
          {rule().senderMemory ? <SettingsRow title="Decisions before it learns" description="Your own choices only: applying, accepting, removing or dismissing a tag. The model's guesses never count.">
            <Select label="Decisions before it learns" class="w-[200px]" value={String(rule().senderMemoryMin ?? 3)}
              items={[2, 3, 5, 10].map(value => ({ label: `${value} times`, value: String(value) }))}
              change={value => rules.change({ senderMemoryMin: Number(value) })} />
          </SettingsRow> : null}
          {rule().senderMemory && learned.data()?.senders.length ? <LearnedSenders senders={learned.data()!.senders} /> : null}
        </SettingsGroup>

        <SettingsGroup title="Model" padded testID="ai-model" description="Where the model runs and which one it is. Test model checks a choice before you save it.">
          <Rows>
            <AIProviderRows provider={model().provider ?? 'ollama'} baseUrl={model().baseUrl} connection={connection.data()}
              ollamaDescription="A local instance, private IP, or Kubernetes service address."
              onChange={patch => setDraft(patch)} />
            <SettingsRow title="Classification engine">
              <Select label="Classification engine" class="w-[320px] max-w-full" value={model().engine} change={value => setDraft({ engine: value as 'chat' })}
                items={[{ label: 'Decision · System One (Clef, Jev, …)', value: 'decision' }, { label: 'Chat · structured JSON', value: 'chat' }]} />
            </SettingsRow>
            <SettingsRow title="Message text" description="Maximum characters per message; attachments are excluded."
              extra={capacity() ? <Text class={'mt-1.5 text-meta leading-[1.5] ' + (model().maxCharacters > capacity()!.characters ? 'text-c-yellow' : 'text-muted-foreground')}>
                {`${capacity()!.model} reads about ${formatCount(capacity()!.characters)} characters (${formatCount(capacity()!.context)}-token context, ${capacity()!.tags} tags).`
                  + (model().maxCharacters > capacity()!.characters ? ' Longer text is cut by the provider, or the request is retried with less.' : '')}
              </Text> : null}>
              <Select label="Message text" class="w-[320px] max-w-full" value={String(model().maxCharacters)} items={textLimits()}
                change={value => setDraft({ maxCharacters: Number(value) })} />
            </SettingsRow>
            <SettingsRow stacked title={model().engine === 'decision' ? 'Decision model' : 'Model'}
              description={remote()
                ? model().engine === 'decision' ? 'Decision models answer one yes/no question per tag and only bill input tokens.' : 'Prices are per million tokens. Privacy facts come from the provider.'
                : model().engine === 'decision' ? 'Decision models answer System One questions. Install them on the Ollama host first.' : 'Install models on the Ollama host first.'}>
              <AIModelPicker testID="ai-model-picker" provider={model().provider ?? 'ollama'} kind={model().engine} baseUrl={model().baseUrl}
                value={model().model} change={value => setDraft({ model: value })} autoSelect info={value => info.set(value)} />
            </SettingsRow>
            <View class="gap-3 pb-1">
              {remote() ? <Alert tone="warning" icon={si['cloud-upload']} title="Mail leaves your network"
                description={`Each classified message's sender, subject and up to ${formatCount(model().maxCharacters)} characters of text are sent to ${connection.data()?.host || 'the provider'} and the model's host. Prefer models marked Zero retention and No training.`} /> : null}
              {switching() && loaded() ? <View class={lookClass("gap-2 rounded-card border border-c-blue/30 bg-c-blue/8 px-4 py-3.5")}>
                <View class="flex-row items-center gap-2">
                  <Icon src={si['arrow-right-left']} size={15} color={tokenColor('foreground-strong')} />
                  <Text class="flex-1 text-small font-semibold text-foreground-strong">{`Switching from ${prior().model} to ${model().model}`}</Text>
                </View>
                {[
                  'Embeddings are not affected. Semantic search uses its own model, so nothing is rebuilt or deleted.',
                  'Tags already applied or suggested stay as they are. Your manual decisions always win.',
                  'Queued, retrying and failed jobs from the old model are cancelled. Queue an archive batch again to classify them with the new one.',
                  ...(estimate() ? [`Roughly $${estimate()!.perThousand.toFixed(estimate()!.perThousand < 1 ? 3 : 2)} per 1,000 messages at most (about ${formatCount(estimate()!.input)} input tokens each).`] : []),
                ].map(line => <View class="flex-row gap-2 pl-1"><Text class="text-small text-foreground">•</Text><Text class="flex-1 text-small leading-[1.5] text-foreground">{line}</Text></View>)}
              </View> : null}
              <Note>Classification adds local tags; mail stays in its server folder. Semantic search has its own model settings.</Note>
              {error() ? <Alert title={error()} tone="error" /> : null}
              {testResult() ? <Text testID="ai-test-result" class="text-small text-c-green">{testResult()}</Text> : null}
            </View>
            <RowActions>
              <View class="flex-1 flex-row flex-wrap items-center gap-2">
                <Button testID="ai-save-model" label="Save model" loading={busy() === 'save'} disabled={!dirty()} press={() => void save()} />
                <Button testID="ai-test-model" label="Test model" variant="outline" tone="neutral" loading={busy() === 'test'} press={() => void test()} />
                {dirty() ? <Text class="text-small text-muted-foreground">Unsaved changes</Text> : null}
              </View>
            </RowActions>
          </Rows>
        </SettingsGroup>

        <SettingsGroup title="Classification queue" padded>
          <Text class="text-small text-muted-foreground">
            {`${formatCount(waiting())} waiting · ${running()} running · ${taggingStatus.data()?.review ?? 0} need review`
              + (failedJobs() ? ` · ${formatCount(failedJobs())} failed` : '')}
          </Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <Select label="Archive classification batch" class="w-[200px]" value={batch()} change={value => batch.set(value)}
              items={[25, 100, 250].map(value => ({ label: `Next ${value} messages`, value: String(value) }))} />
            <Button testID="ai-queue" label="Queue archive batch" variant="soft" disabled={dirty() || !settings.data()?.enabled}
              loading={busy() === 'queue'} press={() => void queue()} />
          </View>
          <Note>Newest unprocessed messages first. The worker makes up to three model requests per run and checks for work every minute. Pausing takes effect at once.</Note>
          {failedJobs() ? <Button testID="ai-retry-failed" label="Retry failed jobs" variant="soft" class="self-start"
            disabled={dirty() || !settings.data()?.enabled} loading={busy() === 'retry'} press={() => void retryFailed()} /> : null}
        </SettingsGroup>
      </>}
  </View>
}
