<script setup lang="ts">
import { type ProviderModel, readableCharacters } from '../../shared/ai-providers'
import { useAccountQuery } from '../composables/useAccountQuery'
const toast = useToast()
const settingsQuery = useAccountQuery('ai-settings', request => request('/api/settings/ai'))
const { data: settingsData, refetch: refresh, error: loadError } = settingsQuery
const { data: liveStatus } = useAccountQuery('status', request => request('/api/status'), Infinity)
await settingsQuery.refresh()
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
const { data: connection } = await useFetch<{ configured: boolean; host: string }>(
  '/api/settings/ai/connection',
)
const draft = ref({
  ...(data.value?.settings || {
    enabled: false,
    provider: 'ollama' as const,
    engine: 'decision' as const,
    baseUrl: 'http://127.0.0.1:11434',
    model: 'postroom-d3:4k',
    autoApply: false,
    threshold: 0.9,
    maxCharacters: 6000,
    senderMemory: true,
    senderMemoryMin: 3,
  }),
})
const saved = ref(JSON.stringify(draft.value))
const dirty = computed(() => JSON.stringify(draft.value) !== saved.value)
const busy = ref(false)
const testing = ref(false)
const queuing = ref(false)
const error = ref('')
const testResult = ref('')
const runtime = ref<{ version: string; context: number; allocatedMiB: number; gpuMiB: number } | null>(null)
const batch = ref(25)
const info = ref<ProviderModel | null>(null)

const remote = computed(() => draft.value.provider === 'openai')
const { data: tagList } = await useFetch<{ tags: unknown[] }>('/api/tags')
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
async function save() {
  busy.value = true
  error.value = ''
  try {
    const result = await $fetch('/api/settings/ai', { method: 'PUT', body: draft.value })
    draft.value = { ...result.settings }
    saved.value = JSON.stringify(draft.value)
    testResult.value = ''
    toast.add({ title: 'AI settings saved' })
    await refresh()
  } catch (e: any) {
    error.value =
      e.data?.data?.issues?.[0]?.message || e.data?.message || 'Could not save AI settings. Try again.'
  } finally {
    busy.value = false
  }
}
async function test() {
  testing.value = true
  error.value = ''
  testResult.value = ''
  runtime.value = null
  try {
    const result = await $fetch('/api/settings/ai/test', { method: 'POST', body: draft.value })
    if (!result.ok) {
      error.value = result.error || 'Connection test failed.'
    } else {
      testResult.value = `Connected. A synthetic order confirmation returned ${result.result!.tags.length} tag suggestion${result.result!.tags.length === 1 ? '' : 's'}.`
      runtime.value = result.runtime
    }
  } catch (e: any) {
    error.value = e.data?.message || 'The test failed. Check the provider and selected model.'
  } finally {
    testing.value = false
  }
}
async function queue() {
  queuing.value = true
  error.value = ''
  try {
    const result = await $fetch('/api/ai/queue', { method: 'POST', body: { recent: batch.value } })
    toast.add({ title: `${result.queued} messages queued for classification` })
    await refresh()
  } catch (e: any) {
    error.value = e.data?.message || 'Could not queue messages. Try again.'
  } finally {
    queuing.value = false
  }
}
async function retryFailed() {
  queuing.value = true
  error.value = ''
  try {
    const result = await $fetch('/api/ai/retry', { method: 'POST' })
    toast.add({ title: `${result.retried} classification jobs queued again` })
    await refresh()
  } catch (e: any) {
    error.value = e.data?.message || 'Could not retry classification.'
  } finally {
    queuing.value = false
  }
}
</script>

<template>
  <section class="ai-settings" aria-labelledby="ai-heading">
    <div class="settings-section-heading">
      <div>
        <h2 id="ai-heading" class="sr-only">Mail classification</h2>
        <p class="muted">Suggest tags with a model in local Ollama or through your AI provider.</p>
      </div>
      <UBadge :color="data?.settings.enabled ? 'primary' : 'neutral'" variant="subtle">{{
        data?.settings.enabled ? 'Enabled' : 'Paused'
      }}</UBadge>
    </div>
    <UAlert
      v-if="loadError"
      color="error"
      title="AI settings could not be loaded"
      description="Refresh this page before editing the configuration."
    />
    <form v-else class="settings-form" @submit.prevent="save">
      <USwitch
        v-model="draft.enabled"
        label="Classify newly indexed mail"
        description="Existing mail is processed only when you queue it below."
      />
      <div class="settings-form-grid">
        <UFormField label="Runs on"
          ><USelect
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
            class="w-full"
        /></UFormField>
        <UFormField
          v-if="!remote"
          label="Ollama address"
          help="A local instance, private IP, or Kubernetes service address."
          ><UInput v-model="draft.baseUrl" type="url" required class="w-full"
        /></UFormField>
        <UFormField label="Classification engine"
          ><USelect
            v-model="draft.engine"
            :items="[
              { label: 'Decision · System One (Clef, Jev, …)', value: 'decision' },
              { label: 'Chat · structured JSON', value: 'chat' },
            ]"
            class="w-full"
        /></UFormField>
        <UFormField label="Message text" help="Maximum characters per message; attachments are excluded."
          ><USelect v-model="draft.maxCharacters" :items="textLimits" class="w-full" />
          <p v-if="capacity" :class="['text-capacity', { over: draft.maxCharacters > capacity.characters }]">
            {{ capacity.model }} reads about {{ capacity.characters.toLocaleString('en-GB') }} characters ({{
              capacity.context.toLocaleString('en-GB')
            }}-token context, {{ capacity.tags }} tags).<template
              v-if="draft.maxCharacters > capacity.characters"
            >
              Longer text is cut by the provider, or the request is retried with less.</template
            >
          </p></UFormField
        >
      </div>
      <UFormField
        :label="draft.engine === 'decision' ? 'Decision model' : 'Model'"
        :help="
          remote
            ? draft.engine === 'decision'
              ? 'Decision models answer one yes/no question per tag and only bill input tokens.'
              : 'Prices are per million tokens. Privacy facts come from the provider.'
            : draft.engine === 'decision'
              ? 'Decision models answer System One questions. Install them on the Ollama host first.'
              : 'Install models on the Ollama host first.'
        "
        ><AIModelPicker
          v-model="draft.model"
          :provider="draft.provider"
          :kind="draft.engine === 'decision' ? 'decision' : 'chat'"
          :base-url="draft.baseUrl"
          auto-select
          @info="info = $event"
      /></UFormField>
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
            Queued, retrying and failed jobs from the old model are cancelled. Queue an archive batch again to
            classify them with the new one.
          </li>
          <li v-if="estimate">
            Roughly ${{ estimate.perThousand.toFixed(estimate.perThousand < 1 ? 3 : 2) }} per 1,000 messages
            at most (about {{ estimate.input.toLocaleString('en-GB') }} input tokens each).
          </li>
        </ul>
      </div>
      <USwitch
        v-model="draft.autoApply"
        label="Automatically apply matching tags"
        description="When off, every suggestion waits in Needs review. Your manual decisions always take priority."
      />
      <UFormField
        v-if="draft.autoApply"
        label="Minimum model score"
        help="Model estimates need checking against your mail; this is not a measured accuracy rate."
        ><USelect
          v-model="draft.threshold"
          :items="[
            { label: '80%', value: 0.8 },
            { label: '90%', value: 0.9 },
            { label: '95%', value: 0.95 },
            { label: '99%', value: 0.99 },
          ]"
          class="w-full"
      /></UFormField>
      <USwitch
        v-model="draft.senderMemory"
        label="Learn from your tagging, per sender"
        description="When you keep giving a sender's mail the same tag, new mail from that address gets it straight away, without asking the model. Tags you keep removing for a sender are never suggested for it again."
      />
      <UFormField
        v-if="draft.senderMemory"
        label="Decisions before it learns"
        help="Your own choices only: applying, accepting, removing or dismissing a tag. The model's guesses never count."
        ><USelect
          v-model="draft.senderMemoryMin"
          :items="[
            { label: '2 times', value: 2 },
            { label: '3 times', value: 3 },
            { label: '5 times', value: 5 },
            { label: '10 times', value: 10 },
          ]"
          class="w-full"
      /></UFormField>
      <details v-if="draft.senderMemory && learned?.senders.length" class="learned-senders">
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
      <p class="settings-note muted">
        Classification adds local tags; mail stays in its server folder. Semantic search has its own model
        settings below.
      </p>
      <UAlert v-if="error" color="error" variant="soft" :description="error" />
      <p v-if="testResult" role="status" class="success-text">{{ testResult }}</p>
      <p v-if="runtime" class="settings-note muted">
        Ollama {{ runtime.version }} · {{ runtime.context.toLocaleString('en-GB') }} token context ·
        {{ runtime.allocatedMiB.toLocaleString('en-GB') }} MiB allocated ·
        {{ runtime.gpuMiB.toLocaleString('en-GB') }} MiB on GPU
      </p>
      <div class="settings-actions">
        <UButton type="submit" :loading="busy" :disabled="!dirty">Save AI settings</UButton
        ><UButton variant="outline" color="neutral" :loading="testing" @click="test">Test model</UButton
        ><span v-if="dirty" class="muted" role="status">Unsaved changes</span>
      </div>
    </form>
    <div class="classification-progress">
      <h3>Classification queue</h3>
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
          :loading="queuing"
          @click="queue"
          >Queue archive batch</UButton
        >
      </div>
      <p class="settings-note muted">
        Newest unprocessed messages first. The worker processes up to three messages per run and checks for
        work every minute. Pausing takes effect when settings are saved.
      </p>
      <UButton
        v-if="data?.queue.failed"
        variant="soft"
        :disabled="dirty || !data.settings.enabled"
        :loading="queuing"
        @click="retryFailed"
        >Retry failed jobs</UButton
      >
      <p
        v-for="job in data?.recent.filter((job: any) => job.error).slice(0, 3)"
        :key="job.id"
        class="error-text"
      >
        {{ job.state }}: {{ job.error }}
      </p>
    </div>
  </section>
</template>

<style scoped>
.learned-senders summary {
  font-size: 13px;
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
  font-size: 12px;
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
  font-size: 12px;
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
  font-size: 13px;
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
