<script setup lang="ts">
import type { ProviderModel } from '../../shared/ai-providers'
import { requestErrorMessage } from '~/utils/request-error'
const toast = useToast()
const { data, error: loadError } = await useFetch('/api/settings/embeddings')
const { data: connection } = await useFetch<{ configured: boolean; host: string }>(
  '/api/settings/ai/connection',
)
const draft = ref({
  ...(data.value?.settings || {
    enabled: true,
    provider: 'ollama' as const,
    baseUrl: 'http://127.0.0.1:11434',
    model: 'postroom-embedding:4k',
    dimensions: 1024,
    batchSize: 16,
    concurrency: 1,
    queryPrefix: 'Instruct: Given a search query, retrieve relevant emails.\nQuery: ',
    passagePrefix: '',
  }),
})
const original = ref(JSON.stringify(draft.value))
const busy = ref(false)
const error = ref('')
const changed = computed(() => JSON.stringify(draft.value) !== original.value)
const needsRebuild = computed(() => {
  const prior = JSON.parse(original.value) as typeof draft.value
  return (['provider', 'model', 'dimensions', 'queryPrefix', 'passagePrefix'] as const).some(
    key => draft.value[key] !== prior[key],
  )
})
const remote = computed(() => draft.value.provider === 'openai')
const confirmed = ref(false)
watch(needsRebuild, () => (confirmed.value = false))
const corpus = computed(() => data.value?.corpus || { chunks: 0, tokens: 0 })
const info = ref<ProviderModel | null>(null)
/** Throughput from the last 50 requests, assuming time per chunk holds as batches grow. */
const pace = computed(() => {
  const recent = data.value?.pace
  if (!recent?.samples || !recent.msPerRequest || !recent.itemsPerRequest) return null
  const msPerChunk = recent.msPerRequest / recent.itemsPerRequest
  // The worker runs about 55 seconds of every minute.
  const perMinute = Math.round((55_000 / msPerChunk) * draft.value.concurrency)
  const minutes = recent.queued / Math.max(perMinute, 1)
  const eta =
    minutes < 90
      ? `${Math.max(1, Math.round(minutes))} min`
      : `${(minutes / 60).toFixed(minutes < 600 ? 1 : 0)} h`
  return { msPerChunk, perMinute, queued: recent.queued, eta }
})
const rebuildCost = computed(() =>
  remote.value && info.value?.inputPrice != null ? (corpus.value.tokens * info.value.inputPrice) / 1e6 : null,
)
const remoteModels = ['openai/text-embedding-3-small', 'openai/text-embedding-3-large']
async function save() {
  busy.value = true
  error.value = ''
  try {
    const result = await $fetch('/api/settings/embeddings', {
      method: 'PUT',
      body: { settings: draft.value, rebuild: needsRebuild.value },
    })
    draft.value = { ...result.settings }
    original.value = JSON.stringify(draft.value)
    toast.add({
      title: result.rebuilt
        ? `Vector index reset · ${result.queued.toLocaleString('en-GB')} chunks queued`
        : 'Embedding settings saved',
    })
    await refreshNuxtData()
  } catch (e) {
    error.value = requestErrorMessage(
      e,
      'Could not verify the embedding model. Check the provider and try again.',
    )
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section aria-labelledby="embedding-heading">
    <div class="settings-section-heading">
      <div>
        <h2 id="embedding-heading" class="sr-only">Semantic search</h2>
        <p class="muted">
          Generate embeddings through local Ollama or your AI provider. These use a separate model from
          classification.
        </p>
      </div>
    </div>
    <UAlert
      v-if="loadError"
      color="error"
      title="Embedding settings could not be loaded"
      description="Refresh this page before editing the configuration."
    />
    <form v-else class="settings-form" @submit.prevent="save">
      <USwitch v-model="draft.enabled" label="Generate embeddings in the background" />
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
            class="w-full" /></UFormField
        ><UFormField v-if="!remote" label="Ollama address"
          ><UInput v-model="draft.baseUrl" type="url" required class="w-full" /></UFormField
        ><UFormField label="Vector dimensions" help="Must be supported by the selected model."
          ><UInput
            v-model.number="draft.dimensions"
            type="number"
            min="32"
            max="4096"
            required
            class="w-full" /></UFormField
        ><UFormField label="Batch size" help="Chunks sent in one request."
          ><USelect
            v-model="draft.batchSize"
            :items="[1, 4, 8, 16, 32, 64, 128]"
            class="w-full" /></UFormField
        ><UFormField
          label="Parallel requests"
          :help="
            remote
              ? 'Requests in flight at once. Raise until the provider rate-limits you.'
              : 'Local Ollama is usually fastest at 1.'
          "
          ><USelect v-model="draft.concurrency" :items="[1, 2, 3, 4, 6, 8, 12, 16]" class="w-full"
        /></UFormField>
      </div>
      <p v-if="pace" class="settings-note muted" role="status">
        Recent pace: about {{ pace.msPerChunk.toFixed(0) }} ms per chunk. At {{ draft.batchSize }} per request
        and {{ draft.concurrency }} at once, that is roughly
        {{ pace.perMinute.toLocaleString('en-GB') }} chunks a minute<template v-if="pace.queued">
          · {{ pace.queued.toLocaleString('en-GB') }} waiting, about {{ pace.eta }} to go</template
        >. An estimate: providers slow down or rate-limit under load.
      </p>
      <UFormField label="Embedding model"
        ><AIModelPicker
          v-model="draft.model"
          :provider="draft.provider"
          kind="embedding"
          :base-url="draft.baseUrl"
          :suggestions="remote ? remoteModels : []"
          @info="info = $event"
      /></UFormField>
      <UAlert
        v-if="info?.dimensions && draft.dimensions > info.dimensions"
        color="warning"
        variant="soft"
        :title="`${info.id} produces at most ${info.dimensions.toLocaleString('en-GB')} dimensions`"
        description="Lower Vector dimensions to match, or saving will fail the model test."
        :actions="[
          { label: `Use ${info.dimensions}`, onClick: () => (draft.dimensions = info!.dimensions!) },
        ]"
      />
      <details class="embedding-prefixes">
        <summary>Retrieval instructions</summary>
        <div class="settings-form-grid">
          <UFormField label="Query prefix" help="Qwen3 uses an instruction on queries only."
            ><UTextarea v-model="draft.queryPrefix" :rows="3" maxlength="500" class="w-full" /></UFormField
          ><UFormField label="Document prefix"
            ><UTextarea v-model="draft.passagePrefix" :rows="3" maxlength="500" class="w-full"
          /></UFormField>
        </div>
      </details>
      <div v-if="needsRebuild" class="rebuild-warning" role="alert">
        <div class="rebuild-warning-head">
          <UIcon name="i-lucide-triangle-alert" />
          <strong>Saving deletes every embedding and builds them again</strong>
        </div>
        <p>
          Vectors from different models (or dimensions, or prefixes) cannot be compared, so the whole vector
          index is wiped. All {{ corpus.chunks.toLocaleString('en-GB') }} mail chunks, about
          {{ corpus.tokens.toLocaleString('en-GB') }} tokens, are queued again<template v-if="remote">
            and sent to <strong>{{ connection?.host || 'your AI provider' }}</strong>, which bills for
            them<template v-if="rebuildCost !== null">
              (roughly ${{ rebuildCost.toFixed(rebuildCost < 1 ? 3 : 2) }} at this model's price)</template
            ></template
          >.
        </p>
        <p>
          Semantic search returns partial results until the rebuild finishes. Keyword search, cached mail,
          tags, calendars and contacts are untouched. Switching back later means rebuilding again.
        </p>
        <UCheckbox v-model="confirmed" label="I understand that all embeddings will be deleted" />
      </div>
      <UAlert v-if="error" color="error" variant="soft" :description="error" />
      <div class="settings-actions">
        <UButton
          type="submit"
          :color="needsRebuild ? 'error' : 'primary'"
          :loading="busy"
          :disabled="!changed || (needsRebuild && !confirmed)"
          >{{ needsRebuild ? 'Delete embeddings & rebuild' : 'Save embedding settings' }}</UButton><span
          class="settings-note muted"
          >The model and dimensions are tested before saving.</span
        >
      </div>
    </form>
  </section>
</template>

<style scoped>
.rebuild-warning {
  display: grid;
  gap: 10px;
  padding: 16px 18px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--ui-text);
  background: color-mix(in oklab, var(--ui-error) 10%, transparent);
  border: 2px solid var(--ui-error);
  border-radius: var(--radius-card);
}

.rebuild-warning-head {
  display: flex;
  gap: 10px;
  align-items: center;
  font-size: 16px;
  color: var(--ui-error);
}

.rebuild-warning-head .iconify {
  flex: none;
  font-size: 22px;
}
</style>
