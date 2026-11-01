<script setup lang="ts">
import { formatDateTime } from '~/utils/dates'
import { ACTIVITY_PREVIEW, collapse, money, shortTime } from '~/utils/activity'

type QueueCounts = Partial<Record<'queued' | 'running' | 'retry' | 'failed' | 'done' | 'cancelled', number>>
type SyncRun = {
  id: number
  source: string
  status: string
  processed: number
  detail?: string | null
  error?: string | null
  started_at: string
}
type ActivityStatus = {
  mail?: { messages: number; remoteMessages: number }
  groupware?: { configured: boolean; objects: number; label: string }
  embeddings?: { enabled: boolean; model: string; queue: QueueCounts }
  classification?: { enabled: boolean; model: string; review: number; queue: QueueCounts }
  runs?: SyncRun[]
}

const props = defineProps<{ status?: ActivityStatus | null; syncing?: boolean }>()
const emit = defineEmits<{ retry: []; sync: []; openDraft: [id: string] }>()

const queueStates = [
  { key: 'done', label: 'Done', tone: 'emerald' },
  { key: 'running', label: 'Running', tone: 'sky' },
  { key: 'queued', label: 'Queued', tone: 'neutral' },
  { key: 'retry', label: 'Retrying', tone: 'amber' },
  { key: 'failed', label: 'Failed', tone: 'rose' },
] as const

function total(queue?: QueueCounts) {
  return queueStates.reduce((sum, state) => sum + (queue?.[state.key] || 0), 0)
}
function percent(part: number, whole: number) {
  return whole ? Math.min(100, Math.round((part / whole) * 1000) / 10) : 0
}
const number = (value?: number) => (value || 0).toLocaleString('en-GB')

const mailProgress = computed(() =>
  percent(props.status?.mail?.messages || 0, props.status?.mail?.remoteMessages || 0),
)
const embeddingQueue = computed(() => props.status?.embeddings?.queue)
const embeddingProgress = computed(() =>
  percent(embeddingQueue.value?.done || 0, total(embeddingQueue.value)),
)
const latestDav = computed(() =>
  props.status?.runs?.find(run => ['groupware', 'nextcloud'].includes(run.source)),
)
const queues = computed(() => [
  { title: 'Semantic index', icon: 'i-lucide-brain-circuit', queue: embeddingQueue.value },
  { title: 'AI tagging', icon: 'i-lucide-sparkles', queue: props.status?.classification?.queue },
])
// Identical consecutive runs (same source, status and error) read as one line with a count.
const runGroups = computed(() =>
  collapse(props.status?.runs || [], run => `${run.source}|${run.status}|${run.error || ''}`),
)
const showAllRuns = ref(false)
const visibleRuns = computed(() =>
  showAllRuns.value ? runGroups.value : runGroups.value.slice(0, ACTIVITY_PREVIEW),
)

type Totals = { requests: number; failed: number; inputTokens: number; outputTokens: number; cost: number }
const { data: aiUsage } = useFetch<{ day: Totals; month: Totals; models: { provider: string }[] }>(
  '/api/settings/ai/usage',
  { server: false },
)
const remoteAI = computed(() => aiUsage.value?.models.some(model => model.provider !== 'ollama') ?? false)
function runIcon(run: SyncRun) {
  if (run.status === 'running') return 'i-lucide-loader-circle'
  if (run.status === 'success') return 'i-lucide-circle-check'
  if (run.status === 'partial') return 'i-lucide-circle-dot'
  return 'i-lucide-circle-alert'
}
function runTone(run: SyncRun) {
  return { running: 'sky', success: 'emerald', partial: 'amber' }[run.status] || 'rose'
}
</script>

<template>
  <div class="dashboard">
    <header class="dashboard-header">
      <div>
        <h1>Activity</h1>
        <p>Background sync and indexing, updated live as work completes.</p>
      </div>
      <UButton
        icon="i-lucide-refresh-cw"
        variant="soft"
        color="neutral"
        :loading="syncing"
        title="Mail syncs live; groupware follows your settings. This starts a full pass now."
        @click="emit('sync')"
        >Sync now</UButton
      >
    </header>

    <div class="stat-grid">
      <section class="card stat-card tone-emerald">
        <span class="stat-label"><UIcon name="i-lucide-mail" />Mail index</span>
        <strong class="stat-value">{{ number(status?.mail?.messages) }}</strong>
        <span class="stat-detail">of {{ number(status?.mail?.remoteMessages) }} messages on the server</span>
        <div
          class="meter"
          role="progressbar"
          :aria-valuenow="mailProgress"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <span :style="{ transform: `scaleX(${mailProgress / 100})` }" />
        </div>
      </section>
      <section class="card stat-card tone-blue">
        <span class="stat-label"><UIcon name="i-lucide-brain-circuit" />Semantic index</span>
        <strong class="stat-value">{{ embeddingProgress }}%</strong>
        <span class="stat-detail">
          {{ number(embeddingQueue?.done) }} embedded ·
          {{
            number(
              (embeddingQueue?.queued || 0) + (embeddingQueue?.running || 0) + (embeddingQueue?.retry || 0),
            )
          }}
          waiting
        </span>
        <div
          class="meter"
          role="progressbar"
          :aria-valuenow="embeddingProgress"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <span :style="{ transform: `scaleX(${embeddingProgress / 100})` }" />
        </div>
      </section>
      <section class="card stat-card tone-sky">
        <span class="stat-label"
          ><UIcon name="i-lucide-cloud" />{{ status?.groupware?.label || 'Groupware' }}</span
        >
        <strong class="stat-value">{{ number(status?.groupware?.objects) }}</strong>
        <span class="stat-detail">
          {{
            !status?.groupware?.configured
              ? 'Not connected'
              : latestDav
                ? `Last sync ${formatDateTime(latestDav.started_at)} · ${latestDav.status}`
                : 'Waiting for the first sync'
          }}
        </span>
      </section>
      <NuxtLink to="/mail/review" class="card stat-card stat-link tone-amber">
        <span class="stat-label"><UIcon name="i-lucide-sparkles" />Needs review</span>
        <strong class="stat-value">{{ number(status?.classification?.review) }}</strong>
        <span class="stat-detail">
          {{ status?.classification?.enabled ? 'AI tag suggestions waiting for you' : 'AI tagging is off' }}
          <UIcon name="i-lucide-arrow-right" />
        </span>
      </NuxtLink>
      <NuxtLink
        v-if="aiUsage?.month.requests"
        to="/settings?section=ai-provider"
        class="card stat-card stat-link tone-violet"
      >
        <span class="stat-label"><UIcon name="i-lucide-receipt" />AI spend · 30 days</span>
        <strong class="stat-value">{{ remoteAI ? money(aiUsage.month.cost) : 'Local' }}</strong>
        <span class="stat-detail">
          <template v-if="remoteAI">{{ money(aiUsage.day.cost) }} today · </template
          >{{ number(aiUsage.month.requests) }} requests<template v-if="aiUsage.month.failed">
            · {{ number(aiUsage.month.failed) }} failed</template
          >
          <UIcon name="i-lucide-arrow-right" />
        </span>
      </NuxtLink>
    </div>

    <div class="dashboard-grid activity-grid">
      <div class="activity-column">
        <section class="card" aria-labelledby="activity-runs">
          <h2 id="activity-runs" class="card-title"><UIcon name="i-lucide-history" />Recent runs</h2>
          <ol v-if="runGroups.length" class="run-list">
            <li
              v-for="group in visibleRuns"
              :key="group.item.id"
              :class="['run-item', `tone-${runTone(group.item)}`]"
              :title="group.item.error || group.item.detail || undefined"
            >
              <UIcon
                :name="runIcon(group.item)"
                :class="['run-icon', { 'animate-spin': group.item.status === 'running' }]"
              />
              <strong>{{
                group.item.source === 'mail' ? 'Mail' : status?.groupware?.label || 'Groupware'
              }}</strong>
              <span class="run-status">{{ group.item.status }}</span>
              <span class="run-detail">
                <template v-if="group.items.length > 1">×{{ group.items.length }} · </template
                >{{ number(group.items.reduce((sum, run) => sum + run.processed, 0)) }} processed<template
                  v-if="group.item.error"
                >
                  · <span class="error-text">{{ group.item.error }}</span></template
                ><template v-else-if="group.item.detail"> · {{ group.item.detail }}</template>
              </span>
              <time :datetime="group.item.started_at" :title="formatDateTime(group.item.started_at)">{{
                shortTime(group.item.started_at)
              }}</time>
            </li>
          </ol>
          <UButton
            v-if="runGroups.length > ACTIVITY_PREVIEW"
            variant="link"
            color="neutral"
            size="sm"
            :icon="showAllRuns ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
            class="activity-more"
            @click="showAllRuns = !showAllRuns"
            >{{ showAllRuns ? 'Show fewer' : `Show ${runGroups.length - ACTIVITY_PREVIEW} more` }}</UButton
          >
          <div v-if="!runGroups.length" class="pane-empty">
            <UIcon name="i-lucide-history" />
            <h2>No runs yet</h2>
            <p>Use Sync now above to start the first run.</p>
          </div>
        </section>
        <MailWriteActivity @open-draft="emit('openDraft', $event)" />
      </div>

      <div class="queue-stack">
        <QueueFeed />
        <section v-for="item in queues" :key="item.title" class="card" :aria-label="`${item.title} queue`">
          <h2 class="card-title"><UIcon :name="item.icon" />{{ item.title }}</h2>
          <div class="queue-bar" aria-hidden="true">
            <span
              v-for="state in queueStates"
              :key="state.key"
              :class="`tone-${state.tone}`"
              :style="{ flexGrow: item.queue?.[state.key] || 0 }"
            />
          </div>
          <dl class="queue-legend">
            <div v-for="state in queueStates" :key="state.key" :class="`tone-${state.tone}`">
              <dt><span class="legend-dot" />{{ state.label }}</dt>
              <dd>{{ number(item.queue?.[state.key]) }}</dd>
            </div>
          </dl>
          <UButton
            v-if="item.queue === embeddingQueue && embeddingQueue?.failed"
            variant="soft"
            size="sm"
            icon="i-lucide-rotate-ccw"
            @click="emit('retry')"
          >
            Retry failed jobs
          </UButton>
        </section>
      </div>
    </div>
  </div>
</template>

<style>
.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--pane-gap);
}

.stat-card {
  display: grid;
  gap: 6px;
  align-content: start;
}

.stat-link {
  transition:
    border-color 0.15s ease-out,
    transform 0.15s ease-out;
}

.stat-link:hover {
  border-color: color-mix(in oklab, var(--tone) 45%, transparent);
  transform: translateY(-1px);
}

.stat-label {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}

.stat-label .iconify {
  color: var(--tone);
}

.stat-value {
  font-size: 28px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.02em;
}

.stat-detail {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
  font-size: 12px;
  color: var(--muted);
}

.meter {
  height: 6px;
  margin-top: 6px;
  overflow: hidden;
  background: var(--subtle);
  border-radius: 999px;
}

.meter span {
  display: block;
  width: 100%;
  height: 100%;
  background: var(--tone);
  border-radius: inherit;
  transform-origin: left;
  transition: transform 0.4s ease-out;
}

.activity-grid {
  grid-template-columns: minmax(0, 1.4fr) minmax(300px, 1fr);
  align-items: start;
}

.activity-column {
  display: grid;
  gap: var(--pane-gap);
  min-width: 0;
}

/* One line per entry: icon, name, status, detail, time. */
.run-list {
  display: grid;
  padding: 0;
  margin: 0;
  list-style: none;
}

.run-item {
  display: grid;
  grid-template-columns: auto auto auto minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  min-height: 36px;
  font-size: 13px;
  border-top: 1px solid var(--line);
}

.run-item:first-child {
  border-top: 0;
}

.run-icon {
  color: var(--tone);
}

.run-item strong {
  font-weight: 600;
  color: var(--ui-text-highlighted);
}

.run-status {
  padding: 1px 7px;
  font-size: 11px;
  font-weight: 600;
  color: var(--tone);
  text-transform: capitalize;
  background: color-mix(in oklab, var(--tone) 15%, transparent);
  border-radius: 999px;
}

.run-detail {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.run-detail .error-text {
  margin: 0;
}

.run-item time {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  white-space: nowrap;
}

.activity-more {
  margin-top: 4px;
}

.dashboard-header > button {
  flex-shrink: 0;
  white-space: nowrap;
}

/* Phones: name, status and time on top, the detail on its own line below. Shared by mail actions. */
@media (width <= 640px) {
  .run-item {
    grid-template-areas:
      'icon name status end'
      '. detail detail detail';
    grid-template-columns: auto auto minmax(0, 1fr) auto;
    row-gap: 0;
    padding-block: 6px;
  }

  .run-item > :nth-child(1) {
    grid-area: icon;
  }

  .run-item > :nth-child(2) {
    grid-area: name;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .run-item > :nth-child(3) {
    grid-area: status;
    justify-self: start;
  }

  .run-item > :nth-child(4) {
    grid-area: detail;
  }

  .run-item > :nth-child(5) {
    grid-area: end;
  }
}

.queue-stack {
  display: grid;
  gap: var(--pane-gap);
}

.queue-bar {
  display: flex;
  gap: 2px;
  height: 10px;
  overflow: hidden;
  background: var(--subtle);
  border-radius: 999px;
}

.queue-bar span {
  flex-basis: 0;
  min-width: 0;
  background: var(--tone);
}

.queue-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin: 12px 0 4px;
}

.queue-legend div {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 12px;
}

.queue-legend dt {
  display: flex;
  gap: 8px;
  align-items: center;
  color: var(--muted);
}

.queue-legend dd {
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
}

.legend-dot {
  width: 8px;
  height: 8px;
  background: var(--tone);
  border-radius: 50%;
}

@media (width <= 1000px) {
  .activity-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (width < 700px) {
  .run-item {
    grid-template-columns: 16px minmax(0, 1fr) auto;
    gap: 4px 8px;
    padding-block: 10px;
  }

  .run-detail {
    grid-column: 2 / -1;
    overflow: visible;
    overflow-wrap: anywhere;
    white-space: normal;
  }

  .run-item time {
    grid-column: 2 / -1;
    justify-self: end;
  }
}
</style>
