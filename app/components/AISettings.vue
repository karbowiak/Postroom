<script setup lang="ts">
const toast = useToast()
const { data, refresh, error: loadError } = await useFetch('/api/settings/ai')
const draft = ref({
  ...(data.value?.settings || {
    enabled: false,
    engine: 'decision' as const,
    baseUrl: 'http://127.0.0.1:11434',
    model: 'postroom-d3:4k',
    autoApply: false,
    threshold: 0.9,
    maxCharacters: 6000,
  }),
})
const saved = ref(JSON.stringify(draft.value))
const dirty = computed(() => JSON.stringify(draft.value) !== saved.value)
const busy = ref(false)
const testing = ref(false)
const queuing = ref(false)
const error = ref('')
const testResult = ref('')
const models = ref<{ name: string; parameters: string }[]>([])
const runtime = ref<{ version: string; context: number; allocatedMiB: number; gpuMiB: number } | null>(null)
const batch = ref(25)
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void loadModels()
  timer = setInterval(() => void refresh(), 5000)
})
onBeforeUnmount(() => clearInterval(timer))
async function loadModels() {
  const result = await $fetch('/api/settings/ai/models')
  models.value = result.models
  if (result.error) error.value = result.error
}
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
    models.value = result.models
    if (!result.ok) {
      error.value = result.error || 'Connection test failed.'
    } else {
      testResult.value = `Connected. A synthetic order confirmation returned ${result.result!.tags.length} tag suggestion${result.result!.tags.length === 1 ? '' : 's'}.`
      runtime.value = result.runtime
    }
  } catch (e: any) {
    error.value = e.data?.message || 'The test failed. Check the Ollama address and selected engine.'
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
        <p class="muted">Suggest tags with a model running in local Ollama.</p>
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
        <UFormField label="Ollama address" help="A local instance, private IP, or Kubernetes service address."
          ><UInput v-model="draft.baseUrl" type="url" required class="w-full"
        /></UFormField>
        <UFormField label="Classification engine"
          ><USelect
            v-model="draft.engine"
            :items="[
              { label: 'Chat · structured JSON', value: 'chat' },
              { label: 'Decision · Nimble / System One', value: 'decision' },
            ]"
            class="w-full"
        /></UFormField>
        <UFormField
          label="Model"
          help="Decision models use System One. Install models on the Ollama host first."
          ><div class="model-field">
            <UInput v-model="draft.model" list="ai-installed-models" required class="w-full" /><UButton
              icon="i-lucide-refresh-cw"
              variant="ghost"
              color="neutral"
              aria-label="Refresh installed Ollama models"
              @click="loadModels"
            />
          </div>
          <datalist id="ai-installed-models">
            <option v-for="model in models" :key="model.name" :value="model.name">
              {{ model.parameters }}
            </option>
          </datalist></UFormField
        >
        <UFormField label="Message text" help="Maximum characters per message; attachments are excluded."
          ><USelect
            v-model="draft.maxCharacters"
            :items="[
              { label: '3,000 characters', value: 3000 },
              { label: '6,000 characters', value: 6000 },
              { label: '12,000 characters', value: 12000 },
            ]"
            class="w-full"
        /></UFormField>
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
