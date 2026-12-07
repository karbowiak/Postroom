<script setup lang="ts">
import { computed } from 'vue'
import PostroomModal from './PostroomModal.vue'
import type { MailTriageStatus } from '~/types/api'
import { triageLabel, triageOutcome, type TriageTarget } from '~/composables/useInboxTriage'
import { inboxDayDate } from '~/utils/inbox-cards'

/** The review step of Mark all done: exact counts from the server snapshot, then progress and results. */
const props = defineProps<{
  phase: 'loading' | 'review' | 'running' | 'done' | 'error'
  status: MailTriageStatus | null
  target: TriageTarget | null
  error: string
  /** Names of the mail accounts, for missing Archive folders. */
  accountLabels?: Record<number, string>
}>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ confirm: []; resume: [] }>()

const count = (value: number, one: string, many = `${one}s`) =>
  `${value.toLocaleString('en-GB')} ${value === 1 ? one : many}`
const title = computed(() =>
  props.status && props.target ? triageLabel(props.status.eligible, props.target) : 'Mark all done',
)
const handled = computed(() =>
  props.status
    ? props.status.archived + props.status.skipped + props.status.failed + props.status.uncertain
    : 0,
)
const missingArchive = computed(() =>
  (props.status?.accounts || [])
    .filter(account => account.unavailable > 0)
    .map(account => ({
      id: account.mailAccountId,
      text: `${count(account.unavailable, 'message')} in ${props.accountLabels?.[account.mailAccountId] || 'one mail account'} ${account.unavailable === 1 ? 'stays' : 'stay'}: no Archive folder`,
    })),
)
const canContinue = computed(
  () => props.phase === 'error' && !!props.status?.confirmed && props.status.nextBatch !== null,
)
</script>

<template>
  <PostroomModal
    v-model:open="open"
    :title="title"
    :description="
      target
        ? `From ${inboxDayDate(target.day)}${target.bundle ? `, ${target.bundle} bundle` : ''}`
        : undefined
    "
    :dismissible="phase !== 'running'"
    :close="phase !== 'running'"
    :close-on-outside="phase !== 'running'"
    :ui="{ title: 'pe-8' }"
  >
    <template #body>
      <div class="triage-body" aria-live="polite">
        <p v-if="phase === 'loading'" class="triage-line" role="status">
          <UIcon name="i-lucide-loader-circle" class="animate-spin" />Counting the messages on this day…
        </p>
        <template v-else-if="status">
          <ul class="triage-facts">
            <li>
              <UIcon name="i-lucide-archive" />{{ count(status.eligible, 'message') }}
              {{ phase === 'review' ? 'will move to Archive' : 'reviewed for Archive' }}
            </li>
            <li v-if="status.pinned">
              <UIcon name="i-lucide-flag" />{{ count(status.pinned, 'flagged message') }}
              {{ status.pinned === 1 ? 'stays' : 'stay' }} in the Inbox
            </li>
            <li v-for="item in missingArchive" :key="item.id">
              <UIcon name="i-lucide-folder-x" />{{ item.text }}
            </li>
            <li v-if="phase === 'review'" class="muted">
              <UIcon name="i-lucide-info" />Read state and tags stay. Mail that arrives after this review
              stays in the Inbox.
            </li>
          </ul>
          <div
            v-if="phase === 'running' || phase === 'done' || (phase === 'error' && status.confirmed)"
            class="triage-progress"
          >
            <UProgress :model-value="handled" :max="Math.max(status.eligible, 1)" size="sm" />
            <p class="triage-line" role="status">
              <template v-if="phase === 'running'"
                >Archiving… {{ handled.toLocaleString('en-GB') }} of
                {{ status.eligible.toLocaleString('en-GB') }}</template
              ><template v-else>{{ triageOutcome(status) }}</template>
            </p>
            <p v-if="status.skipped && phase !== 'running'" class="muted">
              Messages that were flagged, moved or changed after the review stay where they are.
            </p>
            <p v-if="status.failed && phase !== 'running'" class="muted">
              Messages that failed stay in the Inbox. Activity lists each attempt.
            </p>
            <p v-if="status.uncertain && phase !== 'running'" class="muted">
              The server has not confirmed every move yet. The next sync settles the count.
            </p>
          </div>
        </template>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
      </div>
    </template>
    <template #footer>
      <div class="triage-actions">
        <UButton
          v-if="phase === 'review'"
          icon="i-lucide-archive"
          :disabled="!status?.eligible"
          @click="emit('confirm')"
          >{{
            status?.eligible ? `Archive ${status.eligible.toLocaleString('en-GB')}` : 'Nothing to archive'
          }}</UButton
        >
        <UButton v-if="canContinue" icon="i-lucide-play" @click="emit('resume')"
          >Continue with {{ status?.remaining.toLocaleString('en-GB') }}</UButton
        >
        <UButton v-if="phase === 'running'" loading disabled>Archiving</UButton>
        <UButton v-else variant="ghost" color="neutral" @click="open = false">{{
          phase === 'review' || phase === 'loading' ? 'Cancel' : 'Close'
        }}</UButton>
      </div>
    </template>
  </PostroomModal>
</template>

<style scoped>
@layer postroom {
  .triage-body {
    display: grid;
    gap: 14px;
  }

  .triage-facts {
    display: grid;
    gap: 8px;
    padding: 0;
    margin: 0;
    list-style: none;
  }

  .triage-facts li,
  .triage-line {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    font-size: var(--text-body);
    line-height: 20px;
  }

  .triage-facts .iconify,
  .triage-line .iconify {
    flex-shrink: 0;
    margin-top: 4px;
  }

  .triage-progress {
    display: grid;
    gap: 8px;
  }

  .triage-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    justify-content: flex-end;
    width: 100%;
  }
}
</style>
