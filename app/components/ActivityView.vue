<script setup lang="ts">
import { formatDateTime } from '~/utils/dates'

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
  nextcloud?: { configured: boolean; objects: number }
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
const latestDav = computed(() => props.status?.runs?.find(run => run.source === 'nextcloud'))
const queues = computed(() => [
  { title: 'Semantic index', icon: 'i-lucide-brain-circuit', queue: embeddingQueue.value },
  { title: 'AI tagging', icon: 'i-lucide-sparkles', queue: props.status?.classification?.queue },
])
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
        title="Mail and Nextcloud already sync live; this forces a full pass now"
        @click="emit('sync')"
        >Sync now</UButton
      >
    </header>

    <MailWriteActivity @open-draft="emit('openDraft', $event)" />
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
        <span class="stat-label"><UIcon name="i-lucide-cloud" />Nextcloud</span>
        <strong class="stat-value">{{ number(status?.nextcloud?.objects) }}</strong>
        <span class="stat-detail">
          {{
            !status?.nextcloud?.configured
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
    </div>

    <div class="dashboard-grid activity-grid">
      <section class="card" aria-labelledby="activity-runs">
        <h2 id="activity-runs" class="card-title"><UIcon name="i-lucide-history" />Recent runs</h2>
        <ol v-if="status?.runs?.length" class="run-list">
          <li v-for="run in status.runs" :key="run.id" :class="['run-item', `tone-${runTone(run)}`]">
            <span class="run-icon">
              <UIcon :name="runIcon(run)" :class="{ 'animate-spin': run.status === 'running' }" />
            </span>
            <div class="run-copy">
              <strong>
                {{ run.source === 'mail' ? 'Mail' : 'Nextcloud' }}
                <span class="run-status">{{ run.status }}</span>
              </strong>
              <span>
                {{ number(run.processed) }} objects processed<template v-if="run.detail">
                  · {{ run.detail }}</template
                >
              </span>
              <span v-if="run.error" class="error-text">{{ run.error }}</span>
            </div>
            <time :datetime="run.started_at">{{ formatDateTime(run.started_at) }}</time>
          </li>
        </ol>
        <div v-else class="pane-empty">
          <UIcon name="i-lucide-history" />
          <h2>No runs yet</h2>
          <p>Use Sync now above to start the first run.</p>
        </div>
      </section>

      <div class="queue-stack">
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
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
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

.run-list {
  display: grid;
  padding: 0;
  margin: 0;
  list-style: none;
}

.run-item {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 12px 0;
  border-top: 1px solid var(--line);
}

.run-item:first-child {
  border-top: 0;
}

.run-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 32px;
  height: 32px;
  color: var(--tone);
  background: color-mix(in oklab, var(--tone) 15%, transparent);
  border-radius: 9px;
}

.run-copy {
  display: grid;
  flex: 1;
  gap: 3px;
  min-width: 0;
  font-size: 12px;
  color: var(--muted);
}

.run-copy strong {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 13px;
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

.run-item time {
  flex-shrink: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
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
  display: grid;
  gap: 6px;
  margin: 14px 0 4px;
}

.queue-legend div {
  display: flex;
  justify-content: space-between;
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
    grid-template-columns: 1fr;
  }
}
</style>
