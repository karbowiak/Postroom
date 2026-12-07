<script setup lang="ts">
import { formatDateTime } from '~/utils/dates'
import { jobLook, jobRowDetail, type QueueJobRow } from '~/utils/background-jobs'
import { relativeTime } from '~/utils/time'
import { useAccountQueue } from '../composables/useAccountQueue'

/** Activity's live view of this account's background jobs: what runs now, what is next, what just ran. */
const { data: queue, now } = useAccountQueue()
const preview = 6
const showAll = ref(false)
const recent = computed(
  () => (showAll.value ? queue.value?.recent : queue.value?.recent.slice(0, preview)) || [],
)

function icon(row: QueueJobRow) {
  if (row.state === 'running') return 'i-lucide-loader-circle'
  if (row.state === 'queued') return row.attempts ? 'i-lucide-rotate-ccw' : 'i-lucide-clock'
  return row.state === 'done' ? 'i-lucide-circle-check' : 'i-lucide-circle-alert'
}
function tone(row: QueueJobRow) {
  return { running: 'sky', queued: row.attempts ? 'amber' : 'neutral', done: 'emerald' }[row.state] || 'rose'
}
const when = (row: QueueJobRow) =>
  row.state === 'running'
    ? relativeTime(row.startedAt, now.value)
    : row.state === 'queued'
      ? row.runAt <= now.value
        ? 'next'
        : relativeTime(row.runAt, now.value)
      : relativeTime(row.finishedAt, now.value)
const at = (row: QueueJobRow) =>
  new Date((row.state === 'queued' ? row.runAt : row.finishedAt || row.startedAt || row.runAt)!).toISOString()
</script>

<template>
  <section class="card queue-feed" aria-labelledby="queue-feed-title">
    <h2 id="queue-feed-title" class="card-title">
      <UIcon name="i-lucide-list-checks" />Background jobs
      <span v-if="queue" class="queue-feed-totals"
        >{{ queue.totals.done.toLocaleString('en-GB') }} done today<template v-if="queue.totals.failed">
          · <span class="error-text">{{ queue.totals.failed }} failed</span></template
        ></span
      >
    </h2>
    <ol v-if="queue?.active.length" class="run-list" aria-label="Running and waiting">
      <li
        v-for="row in queue.active"
        :key="row.id"
        :class="['run-item', `tone-${tone(row)}`]"
        :title="row.error || undefined"
      >
        <UIcon :name="icon(row)" :class="['run-icon', { 'animate-spin': row.state === 'running' }]" />
        <strong>{{ jobLook(row.name).label }}</strong>
        <span class="run-status">{{ row.state === 'queued' && row.attempts ? 'retrying' : row.state }}</span>
        <span class="run-detail"
          >{{ jobRowDetail(row)
          }}<template v-if="row.error">
            · <span class="error-text">{{ row.error }}</span></template
          ></span
        >
        <time :datetime="at(row)" :title="formatDateTime(at(row))">{{ when(row) }}</time>
      </li>
    </ol>
    <p v-else-if="queue" class="queue-feed-idle muted">
      <UIcon name="i-lucide-coffee" />Nothing running or waiting. The scheduler checks every minute.
    </p>

    <h3 v-if="recent.length" class="queue-feed-heading">Recently finished</h3>
    <ol v-if="recent.length" class="run-list" aria-label="Recently finished">
      <li
        v-for="row in recent"
        :key="row.id"
        :class="['run-item', `tone-${tone(row)}`]"
        :title="row.error || undefined"
      >
        <UIcon :name="icon(row)" class="run-icon" />
        <strong>{{ jobLook(row.name).label }}</strong>
        <span class="run-status">{{ row.state === 'done' ? 'done' : 'failed' }}</span>
        <span class="run-detail"
          >{{ jobRowDetail(row)
          }}<template v-if="row.error">
            · <span class="error-text">{{ row.error }}</span></template
          ></span
        >
        <time :datetime="at(row)" :title="formatDateTime(at(row))">{{ when(row) }}</time>
      </li>
    </ol>
    <UButton
      v-if="(queue?.recent.length || 0) > preview"
      variant="link"
      color="neutral"
      size="sm"
      :icon="showAll ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
      class="activity-more"
      @click="showAll = !showAll"
      >{{ showAll ? 'Show fewer' : `Show ${queue!.recent.length - preview} more` }}</UButton
    >
  </section>
</template>

<style scoped>
.card-title {
  flex-wrap: wrap;
}

.queue-feed-totals {
  margin-left: auto;
  font-size: var(--text-meta);
  font-weight: 400;
  color: var(--muted);
}

.queue-feed-heading {
  margin: 14px 0 2px;
  font-size: var(--text-label);
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.queue-feed-idle {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 10px 0;
  font-size: var(--text-small);
}
</style>
