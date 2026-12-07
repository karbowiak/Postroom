<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { aiPresets } from '../../shared/ai-providers'
import { useAccountQuery, useAiConnection } from '../composables/useAccountQuery'
import { useLiveSubscription } from '../composables/useLiveSubscription'
import type { AIUsage } from '../../shared/live'
import { formatDateTime } from '../utils/dates'

type Connection = Awaited<ReturnType<typeof import('../../server/lib/ai-provider').aiConnectionSettings>>
const toast = useToast()
const connectionQuery = useAiConnection()
const { data: connection, refetch: refreshConnection } = connectionQuery
const usageQuery = useAccountQuery('ai-usage', request => request<AIUsage>('/api/settings/ai/usage'))
const usage = usageQuery.data
useLiveSubscription('ai-usage')
await Promise.all([connectionQuery.refresh(), usageQuery.refresh()])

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
const { busy, error, act } = useSettingsAction(refreshConnection)

const save = () =>
  act(
    'save',
    async () => {
      const result = await $fetch<Connection & { models: number }>('/api/settings/ai/connection', {
        method: 'PUT',
        body: { baseUrl: draft.baseUrl, apiKey: draft.apiKey || undefined },
      })
      draft.apiKey = ''
      toast.add({ title: `Connected to ${result.host} · ${result.models.toLocaleString('en-GB')} models` })
    },
    'Could not connect. Check the key.',
  )
const disconnect = () =>
  act(
    'disconnect',
    async () => {
      await $fetch('/api/settings/ai/connection', { method: 'DELETE' })
      toast.add({ title: 'AI provider disconnected' })
    },
    'Could not disconnect the AI provider. Try again.',
  )

const number = (value: number) => value.toLocaleString('en-GB')
function money(value: number | null) {
  if (value === null) return '—'
  if (value === 0) return '$0'
  return value < 0.01 ? `$${value.toFixed(5)}` : `$${value.toFixed(value < 1 ? 4 : 2)}`
}
function time(value: number) {
  return formatDateTime(value)
}
const purposes: Record<string, string> = {
  classify: 'Tagging',
  extract: 'Inbox highlights',
  embed: 'Embedding',
  search: 'Search query',
  test: 'Test',
}
</script>

<template>
  <div class="settings-stack">
    <SettingsGroup
      class="setting-group-padded"
      title-hidden
      title="AI provider"
      description="An OpenAI-compatible endpoint such as Requesty or OpenRouter. Tagging and semantic search can each use it instead of local Ollama. The key is stored encrypted with your account."
    >
      <template #actions>
        <UBadge :color="connection?.configured ? 'primary' : 'neutral'" variant="subtle">{{
          connection?.configured ? connection.host : 'Not connected'
        }}</UBadge>
      </template>
      <form class="setting-rows-form" @submit.prevent="save">
        <SettingsRow title="Provider">
          <USelect v-model="preset" :items="presetItems" aria-label="Provider" class="setting-field" />
        </SettingsRow>
        <SettingsRow title="API address" description="Must be approved for this Postroom instance.">
          <UInput
            v-model="draft.baseUrl"
            type="url"
            required
            aria-label="API address"
            class="setting-field"
          />
        </SettingsRow>
        <SettingsRow
          title="API key"
          :description="
            sameHost && connection?.hasKey
              ? `Saved key ${connection.keyHint}. Leave blank to keep it.`
              : 'Paste a key from your provider dashboard.'
          "
        >
          <UInput
            v-model="draft.apiKey"
            type="password"
            autocomplete="off"
            aria-label="API key"
            :placeholder="sameHost && connection?.hasKey ? '••••••••' + connection.keyHint.slice(1) : ''"
            class="setting-field"
          />
        </SettingsRow>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
        <div class="settings-actions setting-row-actions">
          <UButton type="submit" :loading="!!busy">{{
            connection?.configured ? 'Save & test' : 'Connect'
          }}</UButton>
          <UButton
            v-if="connection?.configured"
            variant="ghost"
            color="neutral"
            :disabled="!!busy"
            @click="disconnect"
            >Disconnect</UButton
          >
          <span class="settings-note muted">The key is checked by listing the provider's models.</span>
        </div>
      </form>
    </SettingsGroup>

    <SettingsGroup title="Requests">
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
        <div class="ai-table-wrap" role="region" aria-label="AI usage by model" tabindex="0">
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
                  <span class="ai-model">{{ row.model }}</span><span class="muted">
                    · {{ row.provider }}</span
                  >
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
      <div v-else class="ai-table-wrap" role="region" aria-label="Recent AI requests" tabindex="0">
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
                <span class="ai-model">{{ row.model }}</span><span class="muted"> · {{ row.provider }}</span>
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
    </SettingsGroup>
  </div>
</template>

<style scoped>
.ai-usage-totals {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr));
  gap: 12px;
  margin: 8px 0 12px;
}

.ai-usage-totals > div {
  display: grid;
  gap: 2px;
  padding: 12px 14px;
  font-size: var(--text-meta);
  background: var(--subtle);
  border-radius: var(--radius-card);
}

.ai-usage-totals strong {
  font-size: var(--text-page);
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
}

.ai-table-wrap {
  margin-bottom: 14px;
  overflow-x: auto;
}

.ai-table {
  width: 100%;
  font-size: var(--text-small);
  border-collapse: collapse;
}

.ai-table th {
  padding: 6px 8px;
  font-weight: 500;
  color: var(--muted);
  text-align: left;
}

.ai-table td {
  padding: 8px;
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
  font-size: var(--text-meta);
}
</style>
