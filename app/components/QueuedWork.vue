<script setup lang="ts">
import { useAccountQuery } from '../composables/useAccountQuery'
import { useNow } from '../composables/useNow'
import { relativeTime } from '~/utils/time'
import { formatDateTime } from '~/utils/dates'
import { requestErrorMessage } from '~/utils/request-error'
import type { WorkKind, WorkSummary } from '../../shared/work-items'

/**
 * Activity's view of the small work background jobs drain: per kind, how much is waiting, when it
 * moves next, which messages failed and why, and a retry for the failures.
 */
const props = defineProps<{ paused?: Partial<Record<WorkKind, boolean>> }>()
/** The settings section whose switch pauses each kind that can be paused. */
const pausedIn: Partial<Record<WorkKind, string>> = { embed: 'Semantic search', classify: 'AI tagging' }
const toast = useToast()
const { data: work, refetch } = useAccountQuery(
  'work-items',
  request => request<WorkSummary[]>('/api/queue/work'),
  { staleTime: 15_000 },
)
const looks: Record<WorkKind, { label: string; icon: string; tone: string; unit: string }> = {
  embed: { label: 'Semantic index', icon: 'i-lucide-brain-circuit', tone: 'blue', unit: 'chunks' },
  classify: { label: 'AI tagging', icon: 'i-lucide-sparkles', tone: 'amber', unit: 'messages' },
  mirror: { label: 'Tag mirroring', icon: 'i-lucide-tags', tone: 'violet', unit: 'tags' },
  notify: { label: 'Push notifications', icon: 'i-lucide-bell', tone: 'sky', unit: 'alerts' },
  card: { label: 'Inbox highlights', icon: 'i-lucide-inbox', tone: 'amber', unit: 'messages' },
}
const segments = [
  { key: 'done', tone: 'emerald' },
  { key: 'running', tone: 'sky' },
  { key: 'waiting', tone: 'neutral' },
  { key: 'retrying', tone: 'amber' },
  { key: 'failed', tone: 'rose' },
] as const

// Relative times ("in 40 s") need a ticking clock between refreshes.
const now = useNow(5_000, 'queue-clock')

const pending = (item: WorkSummary) => item.counts.waiting + item.counts.running + item.counts.retrying
const busy = computed(() => (work.value || []).reduce((sum, item) => sum + pending(item), 0))
const failed = computed(() => (work.value || []).reduce((sum, item) => sum + item.counts.failed, 0))
const number = (value: number) => value.toLocaleString('en-GB')
function counts(item: WorkSummary) {
  const { waiting, running, retrying, failed, done, cancelled } = item.counts
  return [
    waiting && `${number(waiting)} waiting`,
    running && `${number(running)} running`,
    retrying && `${number(retrying)} retrying`,
    failed && `${number(failed)} failed`,
    `${number(done)} done today`,
    cancelled && `${number(cancelled)} skipped`,
  ]
    .filter(Boolean)
    .join(' · ')
}
function when(item: WorkSummary) {
  if (props.paused?.[item.kind] && pending(item)) {
    return pausedIn[item.kind] ? `Paused in Settings → ${pausedIn[item.kind]}` : 'Paused in Settings'
  }
  if (item.counts.running) return 'Working now'
  if (!pending(item)) return 'Idle'
  if (item.nextAt && item.nextAt > now.value) return `Next try ${relativeTime(item.nextAt, now.value)}`
  return `Oldest added ${relativeTime(item.oldestAt, now.value)}`
}
function subject(problem: WorkSummary['problems'][number]) {
  const title = problem.title ? `“${problem.title}”` : 'A message no longer in the index'
  return problem.label ? `${problem.label} on ${title}` : title
}

const retrying = ref<WorkKind | null>(null)
async function retry(kind: WorkKind) {
  retrying.value = kind
  try {
    const { retried } = await $fetch<{ retried: number }>('/api/queue/retry', {
      method: 'POST',
      body: { kind },
    })
    toast.add({ title: `${number(retried)} ${looks[kind].unit} queued again`, icon: 'i-lucide-rotate-ccw' })
    await refetch()
  } catch (error) {
    toast.add({ title: requestErrorMessage(error, 'Could not retry this work.'), color: 'error' })
  } finally {
    retrying.value = null
  }
}
</script>

<template>
  <section class="card" aria-labelledby="queued-work-title">
    <h2 id="queued-work-title" class="card-title">
      <UIcon name="i-lucide-layers" />Queued work
      <span class="queue-feed-totals"
        >{{ busy ? `${number(busy)} in progress` : 'All caught up'
        }}<template v-if="failed">
          · <span class="error-text">{{ number(failed) }} failed</span></template
        ></span
      >
    </h2>
    <ul class="work-list">
      <li v-for="item in work || []" :key="item.kind" :class="['work-row', `tone-${looks[item.kind].tone}`]">
        <div class="work-head">
          <UIcon :name="looks[item.kind].icon" class="work-icon" />
          <strong>{{ looks[item.kind].label }}</strong>
          <span class="work-when">{{ when(item) }}</span>
        </div>
        <div class="queue-bar" aria-hidden="true">
          <span
            v-for="segment in segments"
            :key="segment.key"
            :class="`tone-${segment.tone}`"
            :style="{ flexGrow: item.counts[segment.key] }"
          />
        </div>
        <p class="work-counts">{{ counts(item) }}</p>
        <ul
          v-if="item.problems.length"
          class="work-problems"
          :aria-label="`${looks[item.kind].label} problems`"
        >
          <li v-for="problem in item.problems" :key="problem.id" :title="problem.error">
            <UIcon
              :name="problem.state === 'failed' ? 'i-lucide-circle-alert' : 'i-lucide-rotate-ccw'"
              :class="problem.state === 'failed' ? 'tone-rose' : 'tone-amber'"
            />
            <span class="work-problem-text"
              >{{ subject(problem) }} · <span class="error-text">{{ problem.error }}</span></span
            >
            <time
              :datetime="new Date(problem.retryAt || problem.at).toISOString()"
              :title="formatDateTime(problem.retryAt || problem.at)"
              >{{
                problem.retryAt
                  ? `retry ${relativeTime(problem.retryAt, now)}`
                  : `${problem.attempts}× · ${relativeTime(problem.at, now)}`
              }}</time
            >
          </li>
        </ul>
        <UButton
          v-if="item.counts.failed"
          size="xs"
          variant="soft"
          icon="i-lucide-rotate-ccw"
          :loading="retrying === item.kind"
          class="work-retry"
          @click="retry(item.kind)"
          >Retry {{ number(item.counts.failed) }} failed</UButton
        >
      </li>
    </ul>
  </section>
</template>

<style scoped>
.work-list {
  display: grid;
  gap: 18px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.work-row {
  display: grid;
  gap: 8px;
}

.work-head {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--text-small);
}

.work-icon {
  color: var(--tone);
}

.work-when {
  margin-left: auto;
  font-size: var(--text-meta);
  color: var(--muted);
}

.work-counts {
  font-size: var(--text-meta);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.work-problems {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  margin: 0;
  list-style: none;
  background: var(--subtle);
  border-radius: 10px;
}

.work-problems li {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  font-size: var(--text-meta);
}

.work-problems .tone-rose,
.work-problems .tone-amber {
  color: var(--tone);
}

.work-problem-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.work-problems time {
  color: var(--muted);
  white-space: nowrap;
}

.work-retry {
  justify-self: start;
}
</style>
