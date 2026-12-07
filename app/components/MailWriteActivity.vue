<script setup lang="ts">
import { ACTIVITY_PREVIEW, actionLabel, collapse, shortTime } from '~/utils/activity'
import { useAccountQuery } from '../composables/useAccountQuery'
import { requestErrorMessage } from '../utils/request-error'
import { mailUndoFailed } from '../../shared/mail'
const emit = defineEmits<{ openDraft: [id: string] }>()
const actionsQuery = useAccountQuery('mail-actions', request =>
  request<{ actions: Action[] }>('/api/mail/actions'),
)
const draftsQuery = useAccountQuery('mail-drafts', request =>
  request<{ drafts: Draft[] }>('/api/mail/drafts'),
)
const actions = computed(() => actionsQuery.data.value?.actions || [])
const drafts = computed(() => draftsQuery.data.value?.drafts || [])
const error = ref('')
const feedback = computed(
  () =>
    error.value ||
    (actionsQuery.error.value || draftsQuery.error.value
      ? requestErrorMessage(
          actionsQuery.error.value || draftsQuery.error.value,
          'Could not load mail activity.',
        )
      : ''),
)
const busy = ref(false)
async function load() {
  try {
    await Promise.all([actionsQuery.refetch(true), draftsQuery.refetch(true)])
    error.value = ''
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not load mail activity.')
  }
}
async function undo(id: string) {
  busy.value = true
  error.value = ''
  try {
    const result = await $fetch(`/api/mail/actions/${id}/undo`, {
      method: 'POST',
      body: { requestId: crypto.randomUUID() },
    })
    if (mailUndoFailed(result)) {
      throw new Error('Some messages could not be restored. Refresh the mail list.')
    }
    await load()
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not undo this action.', true)
  } finally {
    busy.value = false
  }
}
type Draft = { id: string; state: string; subject: string; error: string | null }
type Action = {
  id: string
  kind: string
  state: string
  error: string | null
  created_at: number
  undone_by: string | null
  count: number | null
  folder: string | null
}
const pending = computed(() => drafts.value.filter(row => !['draft', 'sent'].includes(row.state)))
// Repeated identical actions (say, marking messages read one by one) fold into one line.
const groups = computed(() =>
  collapse(actions.value as Action[], action =>
    [action.kind, action.folder, action.undone_by ? 'undone' : action.state, action.error].join('|'),
  ),
)
const showAll = ref(false)
const visible = computed(() => (showAll.value ? groups.value : groups.value.slice(0, ACTIVITY_PREVIEW)))
const undoable = (action: Action) => !action.undone_by && ['done', 'partial'].includes(action.state)
const tone = (action: Action) =>
  action.undone_by
    ? 'neutral'
    : action.state === 'done'
      ? 'emerald'
      : action.state === 'failed'
        ? 'rose'
        : 'amber'
</script>
<template>
  <section v-if="pending.length" class="card">
    <h2 class="card-title"><UIcon name="i-lucide-send" />Outbox</h2>
    <ol class="run-list">
      <li v-for="row in pending" :key="row.id" class="run-item tone-amber">
        <UIcon name="i-lucide-send" class="run-icon" />
        <button type="button" class="mail-activity-open" @click="emit('openDraft', row.id)">
          {{ row.subject || '(No subject)' }}
        </button>
        <span class="run-status">{{ row.state === 'uncertain' ? 'Check delivery' : row.state }}</span>
        <span class="run-detail" :title="row.error || undefined">{{
          row.state === 'uncertain' ? 'Will not retry' : row.error || ''
        }}</span>
        <span />
      </li>
    </ol>
  </section>
  <section class="card" aria-labelledby="mail-actions-heading">
    <h2 id="mail-actions-heading" class="card-title">
      <UIcon name="i-lucide-mouse-pointer-click" />Mail actions
    </h2>
    <UAlert v-if="feedback" color="error" :description="feedback" />
    <p v-if="!actions.length" class="muted">Read state, moves and flags will appear here.</p>
    <ol v-else class="run-list">
      <li
        v-for="group in visible"
        :key="group.item.id"
        :class="['run-item', 'mail-action-item', `tone-${tone(group.item)}`]"
        :title="group.item.error || undefined"
      >
        <UIcon name="i-lucide-mail" class="run-icon" />
        <strong>{{ actionLabel(group.item.kind, group.item.folder) }}</strong>
        <span class="run-status">{{ group.item.undone_by ? 'undone' : group.item.state }}</span>
        <span class="run-detail">
          <template v-if="group.items.length > 1">×{{ group.items.length }} · </template
          >{{ group.items.reduce((sum, action) => sum + (action.count || 0), 0).toLocaleString('en-GB') }}
          {{ group.items.reduce((sum, action) => sum + (action.count || 0), 0) === 1 ? 'message' : 'messages'
          }}<template v-if="group.item.error">
            · <span class="error-text">{{ group.item.error }}</span></template
          >
        </span>
        <span class="mail-action-end">
          <UButton
            v-if="undoable(group.item)"
            variant="ghost"
            color="neutral"
            size="xs"
            :disabled="busy"
            :title="group.items.length > 1 ? 'Undo the latest of these' : undefined"
            @click="undo(group.item.id)"
            >Undo</UButton
          ><time :datetime="new Date(group.item.created_at).toISOString()">{{
            shortTime(group.item.created_at)
          }}</time>
        </span>
      </li>
    </ol>
    <UButton
      v-if="groups.length > ACTIVITY_PREVIEW"
      variant="link"
      color="neutral"
      size="sm"
      :icon="showAll ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
      class="activity-more"
      @click="showAll = !showAll"
      >{{ showAll ? 'Show fewer' : `Show ${groups.length - ACTIVITY_PREVIEW} more` }}</UButton
    >
  </section>
</template>
<style>
.mail-activity-open {
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
  color: var(--ui-text-highlighted);
  text-align: left;
  white-space: nowrap;
}

.mail-activity-open:hover {
  text-decoration: underline;
}

.mail-action-end {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: var(--text-meta);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  white-space: nowrap;
}
</style>
