<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useAutosave } from '~/composables/useAutosave'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { type ProviderModel, readableCharacters } from '../../shared/ai-providers'
import {
  useAccountQuery,
  useAiConnection,
  useStatusQuery,
  useTagsQuery,
} from '../composables/useAccountQuery'
const toast = useToast()
const settingsQuery = useAccountQuery('ai-settings', request => request('/api/settings/ai'))
const { data: settingsData, refetch: refresh, error: loadError } = settingsQuery
const { data: liveStatus } = useStatusQuery()
const connectionQuery = useAiConnection()
const tagsQuery = useTagsQuery()
const connection = connectionQuery.data
const tagList = tagsQuery.data
const data = computed(() =>
  settingsData.value ? { ...settingsData.value, ...liveStatus.value?.classification } : undefined,
)
type LearnedRule = {
  address: string
  tag: string
  color: string
  yes: number
  no: number
  rule: 'apply' | 'block'
}
const { data: learned } = useAccountQuery('sender-memory', request =>
  request<{ senders: LearnedRule[] }>('/api/ai/sender-memory'),
)
await Promise.all([settingsQuery.refresh(), connectionQuery.refresh(), tagsQuery.refresh()])
type Settings = NonNullable<typeof settingsData.value>['settings']
const fallback: Settings = {
  enabled: false,
  provider: 'ollama',
  engine: 'decision',
  baseUrl: 'http://127.0.0.1:11434',
  model: 'postroom-d3:4k',
  extraction: { enabled: false, model: null },
  autoApply: false,
  threshold: 0.9,
  maxCharacters: 6000,
  senderMemory: true,
  senderMemoryMin: 3,
}
const stored = computed<Settings>(() => settingsData.value?.settings || fallback)
const pick = <K extends keyof Settings>(value: Settings, keys: readonly K[]) =>
  Object.fromEntries(keys.map(key => [key, value[key]])) as Pick<Settings, K>
// Every section writes the same settings row. Merge each edit after the preceding save refreshes it.
let pendingSave = Promise.resolve<unknown>(undefined)
function saveSettings(changes: Partial<Settings>) {
  const saving = pendingSave.then(async () => {
    const result = await $fetch('/api/settings/ai', { method: 'PUT', body: { ...stored.value, ...changes } })
    await refresh()
    return result.settings
  })
  pendingSave = saving.catch(() => {})
  return saving
}
// How tags are applied saves as it changes; the model choice waits for Save, which is checked.
const ruleKeys = ['enabled', 'autoApply', 'threshold', 'senderMemory', 'senderMemoryMin'] as const
const modelKeys = ['provider', 'engine', 'baseUrl', 'model', 'maxCharacters'] as const
const rules = useAutosave(
  computed(() => pick(stored.value, ruleKeys)),
  {
    save: async value => pick(await saveSettings(value), ruleKeys),
    fallback: 'Could not save tagging settings. Try again.',
  },
)
const { draft: ruleDraft } = rules
const draft = ref(pick(stored.value, modelKeys))
const saved = ref(JSON.stringify(draft.value))
const dirty = computed(() => JSON.stringify(draft.value) !== saved.value)
const { busy, error, act } = useSettingsAction()
const highlights = useSettingsAction()
const storedExtraction = computed(() => stored.value.extraction ?? fallback.extraction)
const extractionEnabled = ref(storedExtraction.value.enabled)
const extractionModel = ref(storedExtraction.value.model ?? '')
const extractionDirty = computed(
  () =>
    extractionEnabled.value !== storedExtraction.value.enabled ||
    (extractionModel.value.trim() || null) !== storedExtraction.value.model,
)
watch(storedExtraction, (value, previous) => {
  if (
    extractionEnabled.value !== previous.enabled ||
    (extractionModel.value.trim() || null) !== previous.model
  ) {
    return
  }
  extractionEnabled.value = value.enabled
  extractionModel.value = value.model ?? ''
})
const testResult = ref('')
const runtime = ref<{ version: string; context: number; allocatedMiB: number; gpuMiB: number } | null>(null)
const batch = ref(25)
const info = ref<ProviderModel | null>(null)

const remote = computed(() => draft.value.provider === 'openai')
// Remote models have far larger contexts than Ollama's 8k-token chat setup.
const textLimits = computed(() =>
  [3000, 6000, 12_000, ...(remote.value ? [24_000, 48_000, 96_000, 200_000] : [])].map(value => ({
    label: `${value.toLocaleString('en-GB')} characters`,
    value,
  })),
)
watch(remote, value => {
  if (!value && draft.value.maxCharacters > 12_000) draft.value.maxCharacters = 12_000
})
const capacity = computed(() => {
  if (!remote.value || !info.value?.context) return null
  const tags = tagList.value?.tags.length ?? 0
  return {
    model: info.value.id,
    context: info.value.context,
    tags,
    characters: readableCharacters(info.value.context, tags),
  }
})
// Decision models answer one calibrated yes/no per tag and cost a fraction of a chat model,
// so a provider switch starts there; Chat stays one click away.
watch(
  () => draft.value.provider,
  () => (draft.value.engine = 'decision'),
)
const prior = computed(() => JSON.parse(saved.value) as typeof draft.value)
const switching = computed(
  () =>
    prior.value.provider !== draft.value.provider ||
    prior.value.model !== draft.value.model ||
    prior.value.engine !== draft.value.engine,
)
/** Upper bound per message: the whole text allowance plus the prompt and tag list, at four characters a token. */
const estimate = computed(() => {
  if (!remote.value || info.value?.inputPrice == null) return null
  const input = (draft.value.maxCharacters + 2500) / 4
  const output = 200
  const perMessage = (input * info.value.inputPrice + output * (info.value.outputPrice ?? 0)) / 1e6
  return { perThousand: perMessage * 1000, input: Math.round(input) }
})
const save = () =>
  act(
    'save',
    async () => {
      draft.value = pick(await saveSettings(draft.value), modelKeys)
      saved.value = JSON.stringify(draft.value)
      testResult.value = ''
      toast.add({ title: 'Model saved' })
    },
    'Could not save AI settings. Try again.',
  )
const saveExtraction = () =>
  highlights.act(
    'save',
    async () => {
      const extraction = { enabled: extractionEnabled.value, model: extractionModel.value.trim() || null }
      await saveSettings({ extraction })
      return 'Inbox highlights saved'
    },
    'Could not save Inbox highlights. Try again.',
  )
const test = () =>
  act(
    'test',
    async () => {
      testResult.value = ''
      runtime.value = null
      const result = await $fetch('/api/settings/ai/test', {
        method: 'POST',
        body: { ...stored.value, ...ruleDraft.value, ...draft.value },
      })
      // A failed test is a normal answer, not an exception.
      if (!result.ok) {
        error.value = result.error || 'Connection test failed.'
      } else {
        testResult.value = `Connected. A synthetic order confirmation returned ${result.result!.tags.length} tag suggestion${result.result!.tags.length === 1 ? '' : 's'}.`
        runtime.value = result.runtime
      }
    },
    'The test failed. Check the provider and selected model.',
  )
// Queueing and retrying share one name, so both buttons show progress for either.
const queue = () =>
  act(
    'queue',
    async () => {
      const result = await $fetch('/api/ai/queue', { method: 'POST', body: { recent: batch.value } })
      toast.add({ title: `${result.queued} messages queued for classification` })
      await refresh()
    },
    'Could not queue messages. Try again.',
  )
const retryFailed = () =>
  act(
    'queue',
    async () => {
      const result = await $fetch('/api/ai/retry', { method: 'POST' })
      toast.add({ title: `${result.retried} classification jobs queued again` })
      await refresh()
    },
    'Could not retry classification.',
  )
</script>

<template>
  <UAlert
    v-if="loadError"
    color="error"
    title="AI settings could not be loaded"
    description="Refresh this page before editing the configuration."
  />
  <div v-else class="settings-stack ai-settings">
    <SettingsGroup
      title="Tagging"
      description="Suggest tags with a model in local Ollama or through your AI provider."
      :autosave="rules"
    >
      <SettingsRow
        title="Classify newly indexed mail"
        description="Existing mail is processed only when you queue it below."
      >
        <USwitch
          :model-value="ruleDraft.enabled"
          aria-label="Classify newly indexed mail"
          @update:model-value="value => rules.change({ enabled: value })"
        />
      </SettingsRow>
      <SettingsRow
        title="Automatically apply matching tags"
        description="When off, every suggestion waits in Needs review. Your manual decisions always take priority."
      >
        <USwitch
          :model-value="ruleDraft.autoApply"
          aria-label="Automatically apply matching tags"
          @update:model-value="value => rules.change({ autoApply: value })"
        />
      </SettingsRow>
      <SettingsRow
        v-if="ruleDraft.autoApply"
        title="Minimum model score"
        description="Model estimates need checking against your mail; this is not a measured accuracy rate."
      >
        <USelect
          :model-value="ruleDraft.threshold"
          :items="[
            { label: '80%', value: 0.8 },
            { label: '90%', value: 0.9 },
            { label: '95%', value: 0.95 },
            { label: '99%', value: 0.99 },
          ]"
          aria-label="Minimum model score"
          class="setting-field"
          @update:model-value="value => rules.change({ threshold: Number(value) })"
        />
      </SettingsRow>
      <SettingsRow
        title="Learn from your tagging, per sender"
        description="When you keep giving a sender's mail the same tag, new mail from that address gets it straight away, without asking the model. Tags you keep removing for a sender are never suggested for it again."
      >
        <USwitch
          :model-value="ruleDraft.senderMemory"
          aria-label="Learn from your tagging, per sender"
          @update:model-value="value => rules.change({ senderMemory: value })"
        />
      </SettingsRow>
      <SettingsRow
        v-if="ruleDraft.senderMemory"
        title="Decisions before it learns"
        description="Your own choices only: applying, accepting, removing or dismissing a tag. The model's guesses never count."
      >
        <USelect
          :model-value="ruleDraft.senderMemoryMin"
          :items="[
            { label: '2 times', value: 2 },
            { label: '3 times', value: 3 },
            { label: '5 times', value: 5 },
            { label: '10 times', value: 10 },
          ]"
          aria-label="Decisions before it learns"
          class="setting-field"
          @update:model-value="value => rules.change({ senderMemoryMin: Number(value) })"
        />
      </SettingsRow>
      <details v-if="ruleDraft.senderMemory && learned?.senders.length" class="learned-senders">
        <summary>{{ learned.senders.length }} learned sender rules</summary>
        <ul>
          <li v-for="rule in learned.senders" :key="rule.address + rule.tag">
            <span class="learned-address" :title="rule.address">{{ rule.address }}</span>
            <UIcon :name="rule.rule === 'apply' ? 'i-lucide-arrow-right' : 'i-lucide-ban'" class="muted" />
            <span :class="['mail-tag', `tag-${rule.color}`, { 'learned-blocked': rule.rule === 'block' }]">{{
              rule.tag
            }}</span>
            <span class="muted">{{
              rule.rule === 'apply' ? `kept ${rule.yes}×` : `removed ${rule.no}×`
            }}</span>
          </li>
        </ul>
      </details>
    </SettingsGroup>

    <SettingsGroup
      class="setting-group-padded"
      title="Model"
      description="Where the model runs and which one it is. Test model checks a choice before you save it."
    >
      <form class="setting-rows-form" @submit.prevent="save">
        <SettingsRow title="Runs on">
          <USelect
            v-model="draft.provider"
            :items="[
              { label: 'Local Ollama', value: 'ollama' },
              {
                label: connection?.configured
                  ? `AI provider · ${connection.host}`
                  : 'AI provider (not connected)',
                value: 'openai',
                disabled: !connection?.configured && draft.provider !== 'openai',
              },
            ]"
            aria-label="Runs on"
            class="setting-field"
          />
        </SettingsRow>
        <SettingsRow
          v-if="!remote"
          title="Ollama address"
          description="A local instance, private IP, or Kubernetes service address."
        >
          <UInput
            v-model="draft.baseUrl"
            type="url"
            required
            aria-label="Ollama address"
            class="setting-field"
          />
        </SettingsRow>
        <SettingsRow title="Classification engine">
          <USelect
            v-model="draft.engine"
            :items="[
              { label: 'Decision · System One (Clef, Jev, …)', value: 'decision' },
              { label: 'Chat · structured JSON', value: 'chat' },
            ]"
            aria-label="Classification engine"
            class="setting-field"
          />
        </SettingsRow>
        <SettingsRow title="Message text">
          <template #description>
            <span>Maximum characters per message; attachments are excluded.</span>
            <span
              v-if="capacity"
              :class="['text-capacity', { over: draft.maxCharacters > capacity.characters }]"
            >
              {{ capacity.model }} reads about {{ capacity.characters.toLocaleString('en-GB') }} characters
              ({{ capacity.context.toLocaleString('en-GB') }}-token context,
              {{ capacity.tags }} tags).<template v-if="draft.maxCharacters > capacity.characters">
                Longer text is cut by the provider, or the request is retried with less.</template
              >
            </span>
          </template>
          <USelect
            v-model="draft.maxCharacters"
            :items="textLimits"
            aria-label="Message text"
            class="setting-field"
          />
        </SettingsRow>
        <SettingsRow
          stacked
          :title="draft.engine === 'decision' ? 'Decision model' : 'Model'"
          :description="
            remote
              ? draft.engine === 'decision'
                ? 'Decision models answer one yes/no question per tag and only bill input tokens.'
                : 'Prices are per million tokens. Privacy facts come from the provider.'
              : draft.engine === 'decision'
                ? 'Decision models answer System One questions. Install them on the Ollama host first.'
                : 'Install models on the Ollama host first.'
          "
        >
          <AIModelPicker
            v-model="draft.model"
            :provider="draft.provider"
            :kind="draft.engine === 'decision' ? 'decision' : 'chat'"
            :base-url="draft.baseUrl"
            auto-select
            @info="info = $event"
          />
        </SettingsRow>
        <UAlert
          v-if="remote"
          color="warning"
          variant="subtle"
          icon="i-lucide-cloud-upload"
          title="Mail leaves your network"
          :description="`Each classified message's sender, subject and up to ${draft.maxCharacters.toLocaleString('en-GB')} characters of text are sent to ${connection?.host || 'the provider'} and the model's host. Prefer models marked Zero retention and No training.`"
        />
        <div v-if="switching && data?.settings" class="switch-impact">
          <strong
            ><UIcon name="i-lucide-arrow-right-left" /> Switching from {{ prior.model }} to
            {{ draft.model }}</strong
          >
          <ul>
            <li>
              <strong>Embeddings are not affected.</strong> Semantic search uses its own model, so nothing is
              rebuilt or deleted.
            </li>
            <li>Tags already applied or suggested stay as they are. Your manual decisions always win.</li>
            <li>
              Queued, retrying and failed jobs from the old model are cancelled. Queue an archive batch again
              to classify them with the new one.
            </li>
            <li v-if="estimate">
              Roughly ${{ estimate.perThousand.toFixed(estimate.perThousand < 1 ? 3 : 2) }} per 1,000 messages
              at most (about {{ estimate.input.toLocaleString('en-GB') }} input tokens each).
            </li>
          </ul>
        </div>
        <p class="settings-note muted">
          Classification adds local tags; mail stays in its server folder. Semantic search has its own model
          settings.
        </p>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
        <p v-if="testResult" role="status" class="success-text">{{ testResult }}</p>
        <p v-if="runtime" class="settings-note muted">
          Ollama {{ runtime.version }} · {{ runtime.context.toLocaleString('en-GB') }} token context ·
          {{ runtime.allocatedMiB.toLocaleString('en-GB') }} MiB allocated ·
          {{ runtime.gpuMiB.toLocaleString('en-GB') }} MiB on GPU
        </p>
        <div class="settings-actions setting-row-actions">
          <UButton type="submit" :loading="busy === 'save'" :disabled="!dirty">Save model</UButton
          ><UButton variant="outline" color="neutral" :loading="busy === 'test'" @click="test"
            >Test model</UButton
          ><span v-if="dirty" class="muted" role="status">Unsaved changes</span>
        </div>
      </form>
    </SettingsGroup>

    <SettingsGroup
      class="setting-group-padded"
      title="Inbox highlights"
      description="A separate Chat model uses one small request per eligible Inbox message."
    >
      <form class="setting-rows-form" @submit.prevent="saveExtraction">
        <SettingsRow
          title="Use a separate Chat model"
          :description="
            stored.engine === 'chat'
              ? 'New mail can share one request for tags and highlights. Use this model for separate requests.'
              : 'Extract highlights from message text after the tagging decision.'
          "
        >
          <USwitch
            v-model="extractionEnabled"
            aria-label="Use a separate Chat model"
            :disabled="!!highlights.busy.value"
          />
        </SettingsRow>
        <SettingsRow
          v-if="extractionEnabled"
          stacked
          title="Extraction model"
          :description="
            stored.provider === 'openai'
              ? `Use a model with structured output from ${connection?.host || 'your AI provider'}.`
              : 'Choose a Chat model installed on the same Ollama host as your tagging model.'
          "
        >
          <AIModelPicker
            v-model="extractionModel"
            :provider="stored.provider"
            kind="chat"
            :base-url="stored.baseUrl"
          />
        </SettingsRow>
        <UAlert
          v-if="highlights.error.value"
          color="error"
          variant="soft"
          :description="highlights.error.value"
        />
        <div class="settings-actions setting-row-actions">
          <UButton
            type="submit"
            variant="soft"
            :loading="highlights.busy.value === 'save'"
            :disabled="!!busy || !extractionDirty || (extractionEnabled && !extractionModel.trim())"
            >Save highlights</UButton
          >
          <span v-if="extractionDirty" class="muted" role="status">Unsaved changes</span>
          <span v-else-if="highlights.notice.value" class="success-text" role="status">{{
            highlights.notice.value
          }}</span>
        </div>
      </form>
    </SettingsGroup>

    <SettingsGroup title="Classification queue">
      <p class="muted">
        {{ data?.queue.done.toLocaleString('en-GB') }} processed ·
        {{ ((data?.queue.queued || 0) + (data?.queue.retry || 0)).toLocaleString('en-GB') }} waiting ·
        {{ data?.queue.running }} running · {{ data?.review }} need review<template v-if="data?.queue.failed">
          · {{ data.queue.failed }} failed</template
        >
      </p>
      <div class="settings-actions">
        <USelect
          v-model="batch"
          :items="[
            { label: 'Next 25 messages', value: 25 },
            { label: 'Next 100 messages', value: 100 },
            { label: 'Next 250 messages', value: 250 },
          ]"
          aria-label="Archive classification batch"
        /><UButton
          variant="soft"
          :disabled="dirty || !data?.settings.enabled"
          :loading="busy === 'queue'"
          @click="queue"
          >Queue archive batch</UButton
        >
      </div>
      <p class="settings-note muted">
        Newest unprocessed messages first. The worker makes up to three model requests per run and checks for
        work every minute. Pausing takes effect at once.
      </p>
      <UButton
        v-if="data?.queue.failed"
        variant="soft"
        :disabled="dirty || !data.settings.enabled"
        :loading="busy === 'queue'"
        @click="retryFailed"
        >Retry failed jobs</UButton
      >
      <p v-for="job in data?.recent.filter(job => job.error).slice(0, 3)" :key="job.id" class="error-text">
        {{ job.state }}: {{ job.error }}
      </p>
    </SettingsGroup>
  </div>
</template>

<style scoped>
.learned-senders summary {
  font-size: var(--text-small);
  color: var(--muted);
  cursor: pointer;
}

.learned-senders ul {
  display: grid;
  gap: 2px;
  max-height: 260px;
  padding: 8px 0 0;
  margin: 0;
  overflow-y: auto;
  list-style: none;
}

.learned-senders li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto 80px;
  gap: 8px;
  align-items: center;
  min-height: 30px;
  font-size: var(--text-meta);
}

.learned-address {
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-mono, ui-monospace, monospace);
  white-space: nowrap;
}

.learned-blocked {
  text-decoration: line-through;
}

.text-capacity {
  margin-top: 6px;
  font-size: var(--text-meta);
  line-height: 1.5;
  color: var(--muted);
}

.text-capacity.over {
  color: var(--ui-warning);
}

.switch-impact {
  display: grid;
  gap: 8px;
  padding: 14px 16px;
  font-size: var(--text-small);
  background: color-mix(in oklab, var(--ui-info) 8%, transparent);
  border: 1px solid color-mix(in oklab, var(--ui-info) 30%, transparent);
  border-radius: var(--radius-card);
}

.switch-impact > strong {
  display: flex;
  gap: 8px;
  align-items: center;
  overflow-wrap: anywhere;
}

.switch-impact ul {
  display: grid;
  gap: 4px;
  padding-left: 18px;
  line-height: 1.5;
  list-style: disc;
}
</style>
