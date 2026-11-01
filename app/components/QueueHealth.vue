<script setup lang="ts">
import { jobDuration, jobLook, jobLooks, relativeTime } from '~/utils/background-jobs'
import { useAccountQueue } from '../composables/useAccountQueue'

/** Settings → System: how each kind of background work for this account is doing. */
const props = defineProps<{ groupwareSchedule?: string }>()
const { data: queue, now } = useAccountQueue()

// Every known job, in a stable order, plus anything new the server reports.
const rows = computed(() => {
  const byName = new Map((queue.value?.jobs || []).map(job => [job.name, job]))
  const names = [...new Set([...Object.keys(jobLooks), ...byName.keys()])]
  return names.map(name => ({ name, look: jobLook(name), job: byName.get(name) }))
})
const when = (name: string, fallback: string) =>
  name === 'dav:sync' && props.groupwareSchedule ? props.groupwareSchedule : fallback
const tiles = computed(() => [
  { label: 'Running', value: queue.value?.totals.running, tone: 'sky', icon: 'i-lucide-loader-circle' },
  { label: 'Waiting', value: queue.value?.totals.queued, tone: 'neutral', icon: 'i-lucide-clock' },
  { label: 'Done · 24 h', value: queue.value?.totals.done, tone: 'emerald', icon: 'i-lucide-circle-check' },
  { label: 'Failed · 24 h', value: queue.value?.totals.failed, tone: 'rose', icon: 'i-lucide-circle-alert' },
])
</script>

<template>
  <section class="setting-group queue-health" aria-labelledby="system-queue">
    <h3 id="system-queue" class="setting-group-title">Background work</h3>
    <p class="settings-note muted">
      A scheduler checks once a minute what is due for your account and queues it; workers run the queue.
    </p>
    <div class="queue-tiles">
      <div v-for="tile in tiles" :key="tile.label" :class="['queue-tile', `tone-${tile.tone}`]">
        <span><UIcon :name="tile.icon" />{{ tile.label }}</span>
        <strong>{{ (tile.value ?? 0).toLocaleString('en-GB') }}</strong>
      </div>
    </div>
    <div class="queue-table" role="table" aria-label="Background jobs">
      <div class="queue-row queue-head" role="row">
        <span role="columnheader">Job</span><span role="columnheader">Now</span
        ><span role="columnheader">Last run</span><span role="columnheader">24 hours</span>
      </div>
      <div
        v-for="{ name, look, job } in rows"
        :key="name"
        :class="['queue-row', `tone-${look.tone}`]"
        role="row"
      >
        <span class="queue-job" role="cell">
          <UIcon :name="look.icon" />
          <span
            ><strong>{{ look.label }}</strong
            ><small>{{ when(name, look.when) }}</small></span
          >
        </span>
        <span role="cell" :class="{ muted: !job?.running && !job?.queued }">
          <template v-if="job?.running"
            ><UIcon name="i-lucide-loader-circle" class="animate-spin" /> Running</template
          >
          <template v-else-if="job?.queued && job.nextRunAt">
            {{ job.nextRunAt <= now ? 'Starting' : `Next ${relativeTime(job.nextRunAt, now)}` }}</template
          >
          <template v-else>Idle</template>
        </span>
        <span role="cell" :title="job?.last?.error || undefined">
          <template v-if="job?.last">
            <span :class="job.last.state === 'failed' ? 'error-text' : undefined">{{
              job.last.state === 'failed' ? 'Failed' : 'OK'
            }}</span>
            <span class="muted">
              · {{ relativeTime(job.last.finishedAt, now) }} · {{ jobDuration(job.last.durationMs) }}</span
            >
          </template>
          <span v-else class="muted">Not run yet</span>
        </span>
        <span role="cell" class="queue-day">
          <template v-if="job?.done || job?.failed">
            {{ job.done.toLocaleString('en-GB') }} {{ job.done === 1 ? 'run' : 'runs'
            }}<template v-if="job.failed">
              · <span class="error-text">{{ job.failed }} failed</span></template
            ><span v-if="job.averageMs" class="muted"> · avg {{ jobDuration(job.averageMs) }}</span>
          </template>
          <span v-else class="muted">—</span>
        </span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.queue-tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 10px;
  margin: 12px 0 14px;
}

.queue-tile {
  display: grid;
  gap: 2px;
  padding: 10px 12px;
  font-size: 12px;
  color: var(--muted);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.queue-tile > span {
  display: flex;
  gap: 6px;
  align-items: center;
}

.queue-tile .iconify {
  color: var(--tone);
}

.queue-tile strong {
  font-size: 20px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
}

.queue-table {
  display: grid;
  margin-bottom: 8px;
  font-size: 13px;
}

.queue-row {
  display: grid;
  grid-template-columns: minmax(200px, 1.4fr) minmax(90px, 0.7fr) minmax(150px, 1fr) minmax(120px, 0.9fr);
  gap: 12px;
  align-items: center;
  min-height: 48px;
  padding-block: 6px;
  border-top: 1px solid var(--line);
}

.queue-row > span {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
  min-width: 0;
}

.queue-head {
  min-height: 32px;
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  border-top: 0;
}

.queue-job {
  flex-wrap: nowrap !important;
  gap: 10px !important;
}

.queue-job > .iconify {
  flex-shrink: 0;
  color: var(--tone);
}

.queue-job > span {
  display: grid;
  min-width: 0;
}

.queue-job small {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.queue-day {
  font-variant-numeric: tabular-nums;
}

@media (width <= 760px) {
  .queue-head {
    display: none;
  }

  .queue-row {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 4px 12px;
  }

  .queue-row > span:nth-child(3),
  .queue-row > span:nth-child(4) {
    grid-column: 1 / -1;
    padding-left: 26px;
    font-size: 12px;
  }
}
</style>
