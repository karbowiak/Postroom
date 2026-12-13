// Inbox highlights: whether a model picks the fact a card shows, what it is sent, and which chat
// model does it (GET and PATCH /api/configuration/ai/highlights). Highlights run at the AI tagging
// provider: on the tagging model when that is a chat model, otherwise on their own chat model.
import { computed, View } from 'nsh'
import { Text } from '../../../ui/text'
import { loadFailed } from '../../../state/query'
import type { Schemas } from '../../../api/client'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Button, Select, Switch } from '../../../ui/controls'
import { LoadError, Note, RowActions, SettingsGroup, SettingsRow, useDraft, useSettingsAction } from '../kit'
import { Rows } from './rows'
import { AIModelPicker } from './AIModelPicker'
import { useAiConnection } from './AIProviderSection'

type Settings = Schemas['HighlightSettings']
const modes = [
  { label: 'Candidate details only', value: 'candidate_metadata' },
  { label: 'Subject and message text', value: 'message_text' },
]

export function HighlightsSection() {
  const { api, queries, toasts } = useWorkspace()
  const query = queries.query(() => ['configuration', 'ai', 'highlights'], () => api.get('/api/configuration/ai/highlights'))
  const tagging = queries.query(() => ['configuration', 'ai', 'tagging'], () => api.get('/api/configuration/ai/tagging'))
  const connection = useAiConnection()
  const { draft, set, changed, reset } = useDraft<Settings>(() => query.data(), { enabled: false, chatModel: null, mode: 'candidate_metadata' })
  const { busy, error, act } = useSettingsAction()
  const model = () => tagging.data()
  // Booleans as computed values: a refetch that leaves them unchanged must not rebuild the
  // branches they choose, or the model picker inside loses its search and sort.
  const decision = computed(() => model()?.engine === 'decision')
  const remote = () => model()?.provider === 'openai'
  /** A decision tagger cannot write highlights, so they always need their own chat model then. */
  const separate = computed(() => decision() || draft().chatModel != null)
  const failed = loadFailed(query, tagging)
  const mode = () => draft().mode ?? 'candidate_metadata'

  const save = () => act('save', async () => {
    const body: Schemas['HighlightPatch'] = { enabled: draft().enabled, mode: mode(), chatModel: separate() ? draft().chatModel || null : null }
    if (body.enabled && separate() && !body.chatModel) throw new Error('Choose a chat model for highlights.')
    reset(await api.patch('/api/configuration/ai/highlights', { body }))
    toasts.notify({ title: 'Highlight settings saved', tone: 'success' })
  }, 'Could not save highlight settings. Try again.')

  return <View testID="settings-section-highlights" class="gap-4">
    {failed()
      ? <LoadError title="Highlight settings could not be loaded" error={query.error() ?? tagging.error()} retry={() => { void query.refetch(); void tagging.refetch() }} />
      : <SettingsGroup title="Inbox highlights" titleHidden padded testID="highlight-settings"
        description="Cards in the Inbox show one key fact from each message, such as a booking or a delivery. Postroom finds candidates itself; a model can pick the right one.">
        <Rows>
          <SettingsRow title="Pick highlights with a model" toggle={() => set({ enabled: !draft().enabled })}
            description="One small request per eligible Inbox message, after it is tagged.">
            <Switch testID="highlights-enabled" label="Pick highlights with a model" checked={draft().enabled} change={value => set({ enabled: value })} />
          </SettingsRow>
          <SettingsRow title="What the model sees" description={mode() === 'message_text'
            ? 'A filtered subject and text excerpt, up to 6,000 bytes and 100 requests a day. No other headers, attachments or links.'
            : 'Only the kind, field type and line number of each candidate. No message text.'}>
            <Select label="What the model sees" class="w-[320px] max-w-full" value={mode()} items={modes}
              change={value => set({ mode: value as Settings['mode'] })} />
          </SettingsRow>
          {decision() ? null : <SettingsRow title="Use a separate chat model" description={model()?.model ? `Otherwise highlights use the tagging model, ${model()!.model}.` : 'Otherwise highlights use the tagging model.'}
            toggle={() => set({ chatModel: draft().chatModel != null ? null : '' })}>
            <Switch testID="highlights-separate" label="Use a separate chat model" checked={draft().chatModel != null}
              change={value => set({ chatModel: value ? draft().chatModel ?? '' : null })} />
          </SettingsRow>}
          {separate() ? <SettingsRow stacked title="Highlight model" description={decision()
            ? 'The tagging model is a decision model, which cannot write highlights. Choose a chat model at the same provider.'
            : 'A chat model at the tagging provider.'}>
            <AIModelPicker testID="highlight-model-picker" provider={model()?.provider ?? 'ollama'} kind="chat" baseUrl={model()?.baseUrl}
              value={draft().chatModel ?? ''} change={value => set({ chatModel: value })} />
          </SettingsRow> : null}
          {draft().enabled && mode() === 'message_text' && remote()
            ? <Alert tone="warning" title="Mail leaves your network"
              description={`Subjects and text excerpts of Inbox messages are sent to ${connection.data()?.host || 'your AI provider'}.`} /> : null}
          {error() ? <Alert title={error()} tone="error" class="mb-3" /> : null}
          <RowActions>
            <View class="flex-1 flex-row flex-wrap items-center gap-2">
              <Button testID="highlights-save" label="Save highlight settings" loading={!!busy()} disabled={!changed()} press={() => void save()} />
              {changed() ? <Text class="text-small text-muted-foreground">Unsaved changes</Text> : null}
            </View>
          </RowActions>
          <Note class="pb-1">Calendar invitations and attachments become highlights without a model.</Note>
        </Rows>
      </SettingsGroup>}
  </View>
}
