<script setup lang="ts">
import { useId } from 'vue'
import { useAccountId, useAccountQuery } from '~/composables/useAccountQuery'
import { requestErrorMessage } from '~/utils/request-error'
import { useQueryCache } from '@pinia/colada'
import {
  type AIProvider,
  type ProviderModel,
  byValue,
  formatPrice,
  privacyFacts,
  valueFrontier,
} from '../../shared/ai-providers'

const props = defineProps<{
  provider: AIProvider
  kind: ProviderModel['kind']
  /** The Ollama address to list from; ignored for remote providers. */
  baseUrl?: string
  /** Shown when the provider lists no models of this kind, so one can still be typed in. */
  suggestions?: string[]
  /** Pick the top model (in the current sort) when the chosen one is not in the list, e.g. after an engine switch. */
  autoSelect?: boolean
}>()
const model = defineModel<string>({ required: true })
const emit = defineEmits<{ info: [model: ProviderModel | null] }>()
const suggestionId = useId()

const search = ref('')
const scored = computed(() => props.kind === 'embedding' || props.kind === 'decision')
const sort = ref<'name' | 'price' | 'score' | 'value'>(scored.value ? 'value' : 'name')
const sortItems = computed(() => [
  { label: 'By name', value: 'name' },
  { label: 'Cheapest first', value: 'price' },
  ...(scored.value
    ? [
        { label: 'Best score', value: 'score' },
        { label: 'Best value', value: 'value' },
      ]
    : []),
])
const filters = reactive({
  zeroRetention: false,
  noTraining: true,
  eu: false,
  structured: props.kind === 'chat',
})
const remote = computed(() => props.provider === 'openai')
const LIMIT = 150

type ModelList = { models: ProviderModel[]; error: string | null }
const queryCache = useQueryCache()
const accountId = useAccountId()
const listQuery = (fresh?: boolean) => ({
  provider: props.provider,
  kind: props.kind === 'decision' ? 'decision' : props.kind,
  baseUrl: remote.value ? undefined : props.baseUrl,
  fresh: fresh || undefined,
})
const modelKey = () => ['ai-models', JSON.stringify(listQuery())]
const key = () => [accountId, ...modelKey()]
// Listed on the server too, so the picker renders with the page instead of growing after it.
const modelsQuery = useAccountQuery(modelKey, request =>
  request<ModelList>('/api/settings/ai/models', { query: listQuery() }),
)
const refreshing = ref(false)
const models = computed(() => modelsQuery.data.value?.models || [])
const loading = computed(() => refreshing.value || modelsQuery.asyncStatus.value === 'loading')
const error = computed(() =>
  modelsQuery.error.value
    ? requestErrorMessage(modelsQuery.error.value, 'Could not list models.')
    : modelsQuery.data.value?.error || '',
)
/** The refresh button skips the server's model cache. */
async function refreshModels() {
  refreshing.value = true
  try {
    queryCache.setQueryData(
      key(),
      await $fetch<ModelList>('/api/settings/ai/models', { query: listQuery(true) }),
    )
  } catch (e: unknown) {
    queryCache.setQueryData(key(), {
      models: models.value,
      error: requestErrorMessage(e, 'Could not list models.'),
    })
  } finally {
    refreshing.value = false
  }
}

const selected = computed(() => models.value.find(item => item.id === model.value) || null)
watch(selected, value => emit('info', value), { immediate: true })

const cost = (item: ProviderModel) => (item.inputPrice ?? Infinity) * 3 + (item.outputPrice ?? Infinity)
const matches = computed(() => {
  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean)
  const list = models.value.filter(item => {
    if (words.some(word => !item.id.toLowerCase().includes(word))) return false
    if (!remote.value) return true
    if (filters.zeroRetention && item.retains !== false) return false
    if (filters.noTraining && item.training === true) return false
    if (filters.eu && item.region !== 'eu') return false
    if (filters.structured && item.structured === false) return false
    return true
  })
  if (sort.value === 'price') return list.toSorted((a, b) => cost(a) - cost(b))
  if (sort.value === 'score') {
    return list.toSorted((a, b) => (b.score ?? -1) - (a.score ?? -1) || cost(a) - cost(b))
  }
  if (sort.value === 'value') return byValue(list)
  return list
})
const frontier = computed(() => valueFrontier(matches.value))
// Only after an engine or address switch: opening Settings must never change a saved model behind your back.
const openedWith = JSON.stringify(key())
watch(models, list => {
  if (JSON.stringify(key()) === openedWith || !props.autoSelect || !list.length) return
  if (list.some(item => item.id === model.value)) return
  const first = matches.value[0] ?? list[0]
  if (first) model.value = first.id
})
const knowsPrivacy = computed(() => models.value.some(item => item.retains !== null))

function context(tokens: number | null) {
  if (!tokens) return ''
  return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M` : `${Math.round(tokens / 1000)}k`
}
function size(bytes?: number) {
  return bytes ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : ''
}
</script>

<template>
  <div class="model-picker">
    <div v-if="models.length || loading" class="model-picker-tools">
      <UInput
        v-model="search"
        icon="i-lucide-search"
        :placeholder="remote ? 'Search models, e.g. gemini flash' : 'Search installed models'"
        class="model-picker-search"
        aria-label="Search models"
      />
      <USelect v-if="remote" v-model="sort" :items="sortItems" aria-label="Sort models" />
      <UButton
        icon="i-lucide-refresh-cw"
        variant="ghost"
        color="neutral"
        :loading="loading"
        aria-label="Refresh model list"
        @click="refreshModels"
      />
    </div>
    <div v-if="remote && knowsPrivacy" class="model-picker-filters">
      <UCheckbox v-model="filters.zeroRetention" label="Zero data retention" />
      <UCheckbox v-model="filters.noTraining" label="Never trains on data" />
      <UCheckbox v-model="filters.eu" label="EU only" />
      <UCheckbox v-if="kind === 'chat'" v-model="filters.structured" label="Structured output" />
    </div>

    <UAlert v-if="error" color="error" variant="soft" :description="error" />

    <template v-if="models.length">
      <p class="model-picker-count muted">
        {{ matches.length.toLocaleString('en-GB') }} of
        {{ models.length.toLocaleString('en-GB') }} models<template v-if="matches.length > LIMIT">
          · showing the first {{ LIMIT }}, search to narrow</template
        >
      </p>
      <div class="model-list" role="listbox" :aria-label="`${kind} models`">
        <button
          v-for="item in matches.slice(0, LIMIT)"
          :key="item.id"
          type="button"
          role="option"
          :aria-selected="item.id === model"
          :class="['model-option', { active: item.id === model }]"
          @click="model = item.id"
        >
          <span class="model-option-name">{{ item.id }}</span>
          <span class="model-option-facts">
            <template v-if="remote">
              <UBadge v-if="frontier.has(item)" color="primary" variant="solid" size="sm">Best value</UBadge>
              <UBadge v-if="item.score" color="primary" variant="subtle" size="sm"
                >{{ item.benchmark }} {{ item.score.toFixed(1) }}</UBadge
              >
              <UBadge
                v-for="fact in privacyFacts(item)"
                :key="fact.label"
                :color="fact.tone"
                variant="subtle"
                size="sm"
                >{{ fact.label }}</UBadge
              >
            </template>
            <span v-else class="muted">{{
              [item.parameters, size(item.size)].filter(Boolean).join(' · ')
            }}</span>
          </span>
          <span v-if="remote" class="model-option-price">
            <template v-if="kind === 'chat'"
              >{{ formatPrice(item.inputPrice) }} in · {{ formatPrice(item.outputPrice) }} out</template
            ><template v-else>{{ formatPrice(item.inputPrice) }} per million input tokens</template>
            <span v-if="item.context" class="muted">· {{ context(item.context) }}</span>
            <span v-if="item.dimensions" class="muted"
              >· {{ item.dimensions.toLocaleString('en-GB') }} dimensions</span
            >
          </span>
        </button>
        <p v-if="!matches.length" class="model-list-empty muted">No model matches these filters.</p>
      </div>
    </template>

    <UFormField
      v-else-if="!loading"
      label="Model ID"
      :help="
        suggestions?.length
          ? `This provider does not list ${kind} models. Enter one, for example ${suggestions[0]}.`
          : 'Enter the model ID exactly as the provider names it.'
      "
      ><UInput v-model="model" :list="suggestionId" required class="w-full" />
      <datalist :id="suggestionId">
        <option v-for="option in suggestions" :key="option" :value="option" /></datalist
    ></UFormField>

    <div v-if="selected" class="model-detail">
      <div class="model-detail-head">
        <strong>{{ selected.id }}</strong>
        <span v-if="remote" class="muted"
          ><template v-if="kind === 'chat'"
            >{{ formatPrice(selected.inputPrice) }} input · {{ formatPrice(selected.outputPrice) }} output per
            million tokens</template
          ><template v-else>{{ formatPrice(selected.inputPrice) }} per million input tokens</template></span
        >
      </div>
      <p v-if="selected.description" class="muted">{{ selected.description }}</p>
      <p v-if="scored && remote" class="muted">
        <template v-if="selected.score && selected.benchmark === 'MMTEB'"
          >Scores {{ selected.score.toFixed(2) }} on multilingual MTEB (MMTEB), as published by its
          authors.</template
        ><template v-else-if="selected.score"
          >{{ selected.score.toFixed(1) }}% accurate on Banking77 intent classification in Requesty's decision
          model benchmark.</template
        ><template v-else>No published benchmark score is on file for this model.</template>
        <template v-if="selected.dimensions">
          Native vectors have {{ selected.dimensions.toLocaleString('en-GB') }} dimensions.</template
        >
      </p>
      <div v-if="remote" class="model-detail-facts">
        <span
          >Data retention:
          <strong>{{
            selected.retains === null
              ? 'not published'
              : selected.retains
                ? selected.retentionDays
                  ? `kept ${selected.retentionDays} days`
                  : 'retained'
                : 'none (zero data retention)'
          }}</strong></span
        >
        <span
          >Training:
          <strong>{{
            selected.training === null ? 'not published' : selected.training ? 'uses your data' : 'never'
          }}</strong></span
        >
        <span v-if="selected.region"
          >Region: <strong>{{ selected.region.toUpperCase() }}</strong></span
        >
      </div>
      <p v-if="selected.privacy" class="settings-note muted">{{ selected.privacy }}</p>
    </div>
    <p v-else-if="model && models.length" class="settings-note muted">
      {{ model }} is not in this provider's list. Pick a model above or check the ID.
    </p>
  </div>
</template>

<style scoped>
.model-picker {
  display: grid;
  gap: 10px;
  min-width: 0;
  container-type: inline-size;
}

.model-picker-tools {
  display: flex;
  gap: 6px;
}

.model-picker-search {
  flex: 1;
  min-width: 0;
}

.model-picker-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
}

.model-picker-count {
  font-size: var(--text-meta);
}

.model-list {
  display: grid;
  grid-auto-rows: max-content;
  align-content: start;
  max-height: 300px;
  overflow-y: auto;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.model-option {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 4px 12px;
  align-items: center;
  padding: 8px 12px;
  text-align: left;
  border-top: 1px solid var(--line);
}

.model-option:first-child {
  border-top: 0;
}

.model-option:hover {
  background: var(--subtle);
}

.model-option.active {
  background: color-mix(in oklab, var(--ui-primary) 12%, transparent);
  box-shadow: inset 3px 0 0 var(--ui-primary);
}

.model-option-name {
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-small);
  color: var(--ui-text-highlighted);
  white-space: nowrap;
}

.model-option-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  justify-content: flex-end;
  font-size: var(--text-meta);
}

.model-option-price .muted {
  margin-left: 4px;
}

.model-option-price {
  grid-column: 1 / -1;
  font-size: var(--text-meta);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.model-list-empty {
  padding: 16px;
  font-size: var(--text-small);
}

.model-detail {
  display: grid;
  gap: 6px;
  padding: 12px 14px;
  font-size: var(--text-small);
  background: var(--subtle);
  border-radius: var(--radius-card);
}

.model-detail-head {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  align-items: baseline;
}

.model-detail-head strong {
  font-family: var(--font-mono, ui-monospace, monospace);
  overflow-wrap: anywhere;
}

.model-detail-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 18px;
}

@container (width <= 440px) {
  .model-picker-tools {
    flex-wrap: wrap;
  }

  .model-picker-search {
    flex-basis: 100%;
  }

  .model-option {
    grid-template-columns: minmax(0, 1fr);
  }

  .model-option-facts {
    justify-content: flex-start;
  }
}
</style>
