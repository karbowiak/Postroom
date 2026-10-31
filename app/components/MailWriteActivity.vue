<script setup lang="ts">
import { useVisibleInterval } from '../composables/useVisibleInterval'
const emit = defineEmits<{ openDraft: [id: string] }>()
const actions = ref<any[]>([])
const drafts = ref<any[]>([])
const error = ref('')
const busy = ref(false)
async function load() {
  try {
    const results = await Promise.all([
      $fetch<{ actions: any[] }>('/api/mail/actions'),
      $fetch<{ drafts: any[] }>('/api/mail/drafts'),
    ])
    actions.value = results[0].actions
    drafts.value = results[1].drafts
    error.value = ''
  } catch (e: any) {
    error.value = e.data?.message || 'Could not load mail activity.'
  }
}
async function undo(id: string) {
  busy.value = true
  error.value = ''
  try {
    const result = await $fetch<any>(`/api/mail/actions/${id}/undo`, {
      method: 'POST',
      body: { requestId: crypto.randomUUID() },
    })
    if (result.results?.some((row: any) => row.state !== 'done')) {
      throw new Error('Some messages could not be restored. Refresh the mail list.')
    }
    await load()
  } catch (e: any) {
    error.value = e.data?.message || e.message || 'Could not undo this action.'
  } finally {
    busy.value = false
  }
}
useVisibleInterval(load, 10_000)
</script>
<template>
  <section class="card dashboard-wide">
    <h2 class="card-title"><UIcon name="i-lucide-send" />Outbox</h2>
    <p v-if="!drafts.some(row => !['draft', 'sent'].includes(row.state))" class="muted">
      No outgoing messages waiting.
    </p>
    <button
      v-for="row in drafts.filter(row => !['draft', 'sent'].includes(row.state))"
      :key="row.id"
      class="mail-activity-row"
      @click="emit('openDraft', row.id)"
    >
      <strong>{{ row.subject || '(No subject)' }}</strong
      ><span>{{ row.state === 'uncertain' ? 'Check delivery · will not retry' : row.state }}</span
      ><small v-if="row.error">{{ row.error }}</small>
    </button>
  </section>
  <section class="card dashboard-wide">
    <h2 class="card-title"><UIcon name="i-lucide-history" />Mail actions</h2>
    <p v-if="!actions.length" class="muted">Read state, moves and flags will appear here.</p>
    <UAlert v-if="error" color="error" :description="error" />
    <div v-for="action in actions" :key="action.id" class="mail-activity-row">
      <div class="mail-activity-summary">
        <strong>{{ action.kind }}</strong
        ><span>{{ action.undone_by ? 'Undone' : action.state }}</span
        ><time>{{ new Date(action.created_at).toLocaleString() }}</time
        ><UButton
          v-if="!action.undone_by && ['done', 'partial'].includes(action.state)"
          variant="ghost"
          color="neutral"
          size="sm"
          :disabled="busy"
          @click="undo(action.id)"
          >Undo</UButton
        >
      </div>
      <small v-if="action.error" class="error-text">{{ action.error }}</small>
    </div>
  </section>
</template>
<style>
.mail-activity-row {
  display: grid;
  gap: 4px;
  width: 100%;
  padding: 12px 0;
  text-align: left;
  border-bottom: 1px solid var(--line);
}

.mail-activity-row:last-child {
  border-bottom: 0;
}

.mail-activity-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
}

.mail-activity-row strong {
  font-size: 14px;
  font-weight: 600;
}

.mail-activity-row span,
.mail-activity-row time,
.mail-activity-row small {
  font-size: 12px;
  color: var(--muted);
}

.mail-activity-summary time {
  margin-left: auto;
}
</style>
