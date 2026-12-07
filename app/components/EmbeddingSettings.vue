<script setup lang="ts">
import { useAccountQuery, useAiConnection } from '~/composables/useAccountQuery'
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import type { ProviderModel } from '../../shared/ai-providers'
import { useSettingsAction } from '~/composables/useSettingsAction'
const toast = useToast()
const query = useAccountQuery('embedding-settings', request => request('/api/settings/embeddings'))
const { data, error: loadError } = query
const connectionQuery = useAiConnection()
const connection = connectionQuery.data
await Promise.all([query.refresh(), connectionQuery.refresh()])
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
const { busy, error, act } = useSettingsAction()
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
const save = () =>
  act(
    'save',
    async () => {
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
      await query.refetch()
    },
    'Could not verify the embedding model. Check the provider and try again.',
  )
</script>
<template>
  <SettingsGroup
    class="setting-group-padded"
    title-hidden
    title="Semantic search"
    description="Generate embeddings through local Ollama or your AI provider. These use a separate model from classification."
  >
    <UAlert
      v-if="loadError"
      color="error"
      title="Embedding settings could not be loaded"
      description="Refresh this page before editing the configuration."
    />
    <form v-else class="setting-rows-form" @submit.prevent="save">
      <SettingsRow title="Generate embeddings in the background">
        <USwitch v-model="draft.enabled" aria-label="Generate embeddings in the background" />
      </SettingsRow>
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
      <SettingsRow v-if="!remote" title="Ollama address">
        <UInput
          v-model="draft.baseUrl"
          type="url"
          required
          aria-label="Ollama address"
          class="setting-field"
        />
      </SettingsRow>
      <SettingsRow title="Vector dimensions" description="Must be supported by the selected model.">
        <UInput
          v-model.number="draft.dimensions"
          type="number"
          min="32"
          max="4096"
          required
          aria-label="Vector dimensions"
          class="setting-field"
        />
      </SettingsRow>
      <SettingsRow title="Batch size" description="Chunks sent in one request.">
        <USelect
          v-model="draft.batchSize"
          :items="[1, 4, 8, 16, 32, 64, 128]"
          aria-label="Batch size"
          class="setting-field"
        />
      </SettingsRow>
      <SettingsRow
        title="Parallel requests"
        :description="
          remote
            ? 'Requests in flight at once. Raise until the provider rate-limits you.'
            : 'Local Ollama is usually fastest at 1.'
        "
      >
        <USelect
          v-model="draft.concurrency"
          :items="[1, 2, 3, 4, 6, 8, 12, 16]"
          aria-label="Parallel requests"
          class="setting-field"
        />
      </SettingsRow>
      <p v-if="pace" class="settings-note muted" role="status">
        Recent pace: about {{ pace.msPerChunk.toFixed(0) }} ms per chunk. At {{ draft.batchSize }} per request
        and {{ draft.concurrency }} at once, that is roughly
        {{ pace.perMinute.toLocaleString('en-GB') }} chunks a minute<template v-if="pace.queued">
          · {{ pace.queued.toLocaleString('en-GB') }} waiting, about {{ pace.eta }} to go</template
        >. An estimate: providers slow down or rate-limit under load.
      </p>
      <SettingsRow stacked title="Embedding model">
        <AIModelPicker
          v-model="draft.model"
          :provider="draft.provider"
          kind="embedding"
          :base-url="draft.baseUrl"
          :suggestions="remote ? remoteModels : []"
          @info="info = $event"
        />
      </SettingsRow>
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
        <SettingsRow stacked title="Query prefix" description="Qwen3 uses an instruction on queries only.">
          <UTextarea
            v-model="draft.queryPrefix"
            :rows="3"
            maxlength="500"
            aria-label="Query prefix"
            class="w-full"
          />
        </SettingsRow>
        <SettingsRow stacked title="Document prefix">
          <UTextarea
            v-model="draft.passagePrefix"
            :rows="3"
            maxlength="500"
            aria-label="Document prefix"
            class="w-full"
          />
        </SettingsRow>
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
      <div class="settings-actions setting-row-actions">
        <UButton
          type="submit"
          :color="needsRebuild ? 'error' : 'primary'"
          :loading="!!busy"
          :disabled="!changed || (needsRebuild && !confirmed)"
          >{{ needsRebuild ? 'Delete embeddings & rebuild' : 'Save embedding settings' }}</UButton><span
          class="settings-note muted"
          >The model and dimensions are tested before saving.</span
        >
      </div>
    </form>
  </SettingsGroup>
</template>

<style scoped>
.rebuild-warning {
  display: grid;
  gap: 10px;
  padding: 16px 18px;
  font-size: var(--text-small);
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
  font-size: var(--text-heading);
  color: var(--ui-error);
}

.rebuild-warning-head .iconify {
  flex: none;
  font-size: var(--text-page);
}
</style>
