<script setup lang="ts">
import { aiPresets } from '../../shared/ai-providers'
import { useVisibleInterval } from '../composables/useVisibleInterval'

type Connection = {
  baseUrl: string
  configured: boolean
  hasKey: boolean
  keyHint: string
  host: string
  origins: string[]
}
type Totals = { requests: number; failed: number; inputTokens: number; outputTokens: number; cost: number }
type Usage = {
  day: Totals
  month: Totals
  models: (Omit<Totals, 'failed'> & { provider: string; model: string; purpose: string; lastAt: number })[]
  recent: {
    id: number
    createdAt: number
    purpose: string
    provider: string
    model: string
    items: number
    inputTokens: number | null
    outputTokens: number | null
    cost: number | null
    durationMs: number
    ok: number
    error: string | null
  }[]
}

const toast = useToast()
const { data: connection, refresh: refreshConnection } = await useFetch<Connection>(
  '/api/settings/ai/connection',
)
const { data: usage, refresh: refreshUsage } = await useFetch<Usage>('/api/settings/ai/usage')
useVisibleInterval(() => refreshUsage(), 10_000, false)

const CUSTOM = '__custom'
const draft = reactive({ baseUrl: connection.value?.baseUrl || (aiPresets[0].baseUrl as string), apiKey: '' })
const presetItems: { label: string; value: string }[] = [
  ...aiPresets.map(item => ({ label: item.label, value: item.baseUrl as string })),
  { label: 'Other OpenAI-compatible', value: CUSTOM },
]
const custom = ref(!aiPresets.some(item => item.baseUrl === draft.baseUrl))
const preset = computed<string>({
  get: () => (custom.value ? CUSTOM : draft.baseUrl),
  set: value => {
    custom.value = value === CUSTOM
    if (!custom.value) draft.baseUrl = value
  },
})
const sameHost = computed(() => {
  try {
    return !!connection.value?.configured && new URL(draft.baseUrl).host === connection.value.host
  } catch {
    return false
  }
})
const busy = ref(false)
const error = ref('')

async function save() {
  busy.value = true
  error.value = ''
  try {
    const result = await $fetch<Connection & { models: number }>('/api/settings/ai/connection', {
      method: 'PUT',
      body: { baseUrl: draft.baseUrl, apiKey: draft.apiKey || undefined },
    })
    draft.apiKey = ''
    toast.add({ title: `Connected to ${result.host} · ${result.models.toLocaleString('en-GB')} models` })
    await refreshConnection()
  } catch (e: unknown) {
    const data = (e as { data?: { message?: string; data?: { issues?: { message: string }[] } } }).data
    error.value = data?.data?.issues?.[0]?.message || data?.message || 'Could not connect. Check the key.'
  } finally {
    busy.value = false
  }
}
async function disconnect() {
  busy.value = true
  try {
    await $fetch('/api/settings/ai/connection', { method: 'DELETE' })
    toast.add({ title: 'AI provider disconnected' })
    await refreshConnection()
  } finally {
    busy.value = false
  }
}

const number = (value: number) => value.toLocaleString('en-GB')
function money(value: number | null) {
  if (value === null) return '—'
  if (value === 0) return '$0'
  return value < 0.01 ? `$${value.toFixed(5)}` : `$${value.toFixed(value < 1 ? 4 : 2)}`
}
function time(value: number) {
  return new Date(value).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}
const purposes: Record<string, string> = {
  classify: 'Tagging',
  embed: 'Embedding',
  search: 'Search query',
  test: 'Test',
}
</script>

<template>
  <div class="settings-stack">
    <section class="setting-group" aria-labelledby="ai-provider-heading">
      <div class="settings-section-heading">
        <div>
          <h2 id="ai-provider-heading" class="sr-only">AI provider</h2>
          <p class="muted">
            An OpenAI-compatible endpoint such as Requesty or OpenRouter. Tagging and semantic search can each
            use it instead of local Ollama. The key is stored encrypted with your account.
          </p>
        </div>
        <UBadge :color="connection?.configured ? 'primary' : 'neutral'" variant="subtle">{{
          connection?.configured ? connection.host : 'Not connected'
        }}</UBadge>
      </div>
      <form class="settings-form" @submit.prevent="save">
        <div class="settings-form-grid">
          <UFormField label="Provider"
            ><USelect v-model="preset" :items="presetItems" class="w-full"
          /></UFormField>
          <UFormField label="API address" help="Must be approved for this Postroom instance."
            ><UInput v-model="draft.baseUrl" type="url" required class="w-full"
          /></UFormField>
          <UFormField
            label="API key"
            :help="
              sameHost && connection?.hasKey
                ? `Saved key ${connection.keyHint}. Leave blank to keep it.`
                : 'Paste a key from your provider dashboard.'
            "
            class="ai-key-field"
            ><UInput
              v-model="draft.apiKey"
              type="password"
              autocomplete="off"
              :placeholder="sameHost && connection?.hasKey ? '••••••••' + connection.keyHint.slice(1) : ''"
              class="w-full"
          /></UFormField>
        </div>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
        <div class="settings-actions">
          <UButton type="submit" :loading="busy">{{
            connection?.configured ? 'Save & test' : 'Connect'
          }}</UButton>
          <UButton
            v-if="connection?.configured"
            variant="ghost"
            color="neutral"
            :disabled="busy"
            @click="disconnect"
            >Disconnect</UButton
          >
          <span class="settings-note muted">The key is checked by listing the provider's models.</span>
        </div>
      </form>
    </section>

    <section class="setting-group" aria-labelledby="ai-usage-heading">
      <h3 id="ai-usage-heading" class="setting-group-title">Requests</h3>
      <div class="ai-usage-totals">
        <div
          v-for="[label, totals] in [
            ['Last 24 hours', usage?.day],
            ['Last 30 days', usage?.month],
          ] as const"
          :key="label"
        >
          <span class="muted">{{ label }}</span>
          <strong>{{ money(totals?.cost ?? 0) }}</strong>
          <span class="muted"
            >{{ number(totals?.requests ?? 0) }} requests ·
            {{ number((totals?.inputTokens ?? 0) + (totals?.outputTokens ?? 0)) }} tokens<template
              v-if="totals?.failed"
            >
              · {{ number(totals.failed) }} failed</template
            ></span
          >
        </div>
      </div>
      <p class="settings-note muted">
        Costs are what the provider reports for each request. Local Ollama requests cost nothing and are
        counted so you can compare.
      </p>

      <template v-if="usage?.models.length">
        <h3 class="setting-group-title">By model · 30 days</h3>
        <div class="ai-table-wrap">
          <table class="ai-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Use</th>
                <th class="num">Requests</th>
                <th class="num">Tokens in / out</th>
                <th class="num">Cost</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in usage.models" :key="row.provider + row.model + row.purpose">
                <td>
                  <span class="ai-model">{{ row.model }}</span
                  ><span class="muted"> · {{ row.provider }}</span>
                </td>
                <td>{{ purposes[row.purpose] || row.purpose }}</td>
                <td class="num">{{ number(row.requests) }}</td>
                <td class="num">{{ number(row.inputTokens) }} / {{ number(row.outputTokens) }}</td>
                <td class="num">{{ money(row.cost) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <h3 class="setting-group-title">Recent requests</h3>
      <p v-if="!usage?.recent.length" class="settings-note muted">No model requests yet.</p>
      <div v-else class="ai-table-wrap">
        <table class="ai-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Use</th>
              <th>Model</th>
              <th class="num">Tokens</th>
              <th class="num">Time</th>
              <th class="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in usage.recent" :key="row.id" :class="{ failed: !row.ok }">
              <td class="nowrap">{{ time(row.createdAt) }}</td>
              <td>
                {{ purposes[row.purpose] || row.purpose
                }}<template v-if="row.items > 1"> · {{ row.items }}</template>
              </td>
              <td>
                <span class="ai-model">{{ row.model }}</span
                ><span class="muted"> · {{ row.provider }}</span>
                <span v-if="row.error" class="error-text ai-error">{{ row.error }}</span>
              </td>
              <td class="num">
                {{ row.inputTokens === null ? '—' : number(row.inputTokens + (row.outputTokens || 0)) }}
              </td>
              <td class="num">{{ (row.durationMs / 1000).toFixed(1) }}s</td>
              <td class="num">{{ money(row.cost) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.ai-key-field {
  grid-column: 1 / -1;
}

.ai-usage-totals {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
  margin: 8px 0 12px;
}

.ai-usage-totals > div {
  display: grid;
  gap: 2px;
  padding: 12px 14px;
  font-size: 12px;
  background: var(--subtle);
  border-radius: var(--radius-card);
}

.ai-usage-totals strong {
  font-size: 22px;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
}

.ai-table-wrap {
  margin-bottom: 14px;
  overflow-x: auto;
}

.ai-table {
  width: 100%;
  font-size: 12.5px;
  border-collapse: collapse;
}

.ai-table th {
  padding: 6px 8px;
  font-weight: 500;
  color: var(--muted);
  text-align: left;
}

.ai-table td {
  padding: 7px 8px;
  vertical-align: top;
  border-top: 1px solid var(--line);
}

.ai-table .num {
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
}

.ai-table .nowrap {
  white-space: nowrap;
}

.ai-table tr.failed td {
  background: color-mix(in oklab, var(--ui-error) 6%, transparent);
}

.ai-model {
  font-family: var(--font-mono, ui-monospace, monospace);
}

.ai-error {
  display: block;
  margin-top: 2px;
  font-size: 12px;
}
</style>
