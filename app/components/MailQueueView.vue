<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'
import { useQuery } from '@pinia/colada'
import { mailQueuePath, mailBundlePath, parseWorkspacePath } from '~/utils/workspace-routes'
import { mailQueueState, type MailQueue, type MailQueuePage } from '../../shared/mail-queue'
const props = defineProps<{ queue: MailQueue; refreshKey: number; tagId?: number }>()
const emit = defineEmits<{ edit: [id: string] }>()
const route = useRoute()
const panes = useTemplateRef<HTMLElement>('panes')
useViewportSegments(panes)
const router = useRouter()
const request = useRequestFetch()
const clock = useMailClock()
const { data: session } = useNuxtData<{ user?: { accountId: string; email?: string } }>('auth-session')
const accountId = session.value?.user?.accountId || ''
const selected = computed(() => parseWorkspacePath(route.path)?.mail?.queueItem || '')
const offset = ref(0)
const filter = ref('')
const busy = ref(false)
const error = ref('')
watch(
  () => props.queue,
  () => {
    offset.value = 0
    filter.value = ''
  },
)
watch(filter, () => {
  offset.value = 0
})
watch(
  () => props.tagId,
  () => {
    offset.value = 0
  },
)
const list = useQuery({
  key: () => [accountId, 'mail-queue', props.queue, offset.value, filter.value, props.tagId ?? ''],
  query: () =>
    request<MailQueuePage>('/api/mail/queue', {
      query: { queue: props.queue, offset: offset.value, limit: 50, query: filter.value, tagId: props.tagId },
    }),
  staleTime: 1000,
})
const preview = useQuery({
  key: () => [accountId, 'mail-queue-item', selected.value],
  query: async () => {
    const [kind, id] = selected.value.split(':')
    if (!id) return null
    if (kind === 'draft') return request(`/api/mail/drafts/${id}`)
    return request(`/api/mail/${Number(id)}`)
  },
  staleTime: 1000,
})
const local = computed(() => selected.value.startsWith('draft:'))
const entry = computed(() =>
  String(preview.data.value?.id) === selected.value.split(':')[1] ? preview.data.value : null,
)
const draft = computed(() => (entry.value && 'state' in entry.value ? entry.value : null))
const remote = computed(() => (entry.value && 'uid' in entry.value ? entry.value : null))
const message = computed(() =>
  !entry.value
    ? null
    : 'to' in entry.value
      ? {
          id: entry.value.id,
          sender: session.value?.user?.email || 'Your account',
          subject: entry.value.subject,
          recipients: [...entry.value.to, ...entry.value.cc].join(', '),
          date: new Date(entry.value.updatedAt).toISOString(),
          folder: props.queue === 'drafts' ? 'Drafts' : 'Outbox',
          flags: [],
          snippet: '',
          mailAccountId: entry.value.mailAccountId,
          tags: [],
          serverKeywords: [],
          text: entry.value.text,
          attachments: entry.value.attachments,
        }
      : entry.value,
)
const rows = computed(() => list.data.value?.messages || [])
const index = computed(() => rows.value.findIndex(row => row.id === selected.value))
function read(id: number | string) {
  return router.push(mailBundlePath(props.tagId, mailQueuePath(props.queue, String(id))))
}
function close() {
  return router.push(mailBundlePath(props.tagId, mailQueuePath(props.queue)))
}
function adjacent(direction: number) {
  const row = rows.value[index.value + direction]
  if (row) void read(row.id)
}
async function refresh() {
  await Promise.all([list.refetch(), preview.refetch()])
}
watch(
  () => props.refreshKey,
  () => void refresh(),
)
async function cancel() {
  if (!draft.value) return
  busy.value = true
  error.value = ''
  try {
    await $fetch(`/api/mail/drafts/${draft.value.id}/cancel`, { method: 'POST' })
    await router.push(mailQueuePath('drafts', selected.value))
    await refresh()
  } catch (e) {
    error.value = requestErrorMessage(e, 'Submission has already started. It can no longer be cancelled.')
  } finally {
    busy.value = false
  }
}
defineExpose({ refresh })
</script>
<template>
  <div ref="panes" :class="['pane-layout', 'mail-panes', { 'reading-queue-item': !!selected }]">
    <section class="pane mail-list-pane" :aria-label="queue === 'drafts' ? 'Drafts' : 'Outbox'">
      <header class="pane-header">
        <div class="pane-title">
          <h1>{{ queue === 'drafts' ? 'Drafts' : 'Outbox' }}</h1>
          <UButton
            icon="i-lucide-refresh-cw"
            variant="ghost"
            color="neutral"
            size="xs"
            aria-label="Refresh messages"
            @click="refresh"
          />
        </div>
        <p class="pane-subline">
          {{ list.data.value?.total || 0 }} {{ queue === 'drafts' ? 'drafts' : 'outgoing messages' }}
        </p>
        <UInput
          v-model="filter"
          icon="i-lucide-search"
          :placeholder="queue === 'drafts' ? 'Filter drafts' : 'Filter Outbox'"
          :aria-label="queue === 'drafts' ? 'Filter drafts' : 'Filter Outbox'"
          class="w-full"
        />
        <slot name="navigation" />
      </header>
      <UAlert
        v-if="list.error.value"
        color="error"
        description="Messages could not be loaded. Refresh to retry."
      />
      <MailList
        v-if="rows.length"
        :rows="rows"
        :selected="[]"
        :selectable="false"
        :current="selected"
        :reference-time="clock"
        @read="read"
      />
      <div v-else class="pane-empty">
        <UIcon :name="queue === 'drafts' ? 'i-lucide-file-pen' : 'i-lucide-send-horizontal'" />
        <h2>
          {{
            list.asyncStatus.value === 'loading'
              ? 'Loading…'
              : queue === 'drafts'
                ? 'No drafts'
                : 'Outbox is empty'
          }}
        </h2>
        <p>
          {{
            queue === 'drafts'
              ? 'Messages you start writing are saved here.'
              : 'Queued messages stay here until submitted. Uncertain delivery stays visible for review.'
          }}
        </p>
      </div>
      <div v-if="offset || list.data.value?.nextOffset != null" class="pane-footer">
        <UButton
          icon="i-lucide-chevron-left"
          aria-label="Previous page"
          variant="ghost"
          color="neutral"
          :disabled="!offset"
          @click="offset = Math.max(0, offset - 50)"
        /><span class="muted"
          >{{ offset + 1 }}–{{ Math.min(offset + 50, list.data.value?.total || 0) }} of
          {{ list.data.value?.total }}</span
        ><UButton
          icon="i-lucide-chevron-right"
          aria-label="Next page"
          variant="ghost"
          color="neutral"
          :disabled="list.data.value?.nextOffset == null"
          @click="offset = list.data.value?.nextOffset || 0"
        />
      </div>
    </section>
    <section class="pane mail-reader-pane" aria-label="Message preview">
      <div v-if="selected" class="pane-toolbar mail-reader-toolbar">
        <UButton
          v-if="draft?.state === 'draft'"
          icon="i-lucide-square-pen"
          variant="soft"
          @click="emit('edit', draft.id)"
          >Edit draft</UButton
        ><UButton
          v-if="draft?.state === 'queued'"
          icon="i-lucide-undo-2"
          variant="soft"
          :loading="busy"
          @click="cancel"
          >Undo send</UButton
        ><span v-if="draft?.state" class="muted">{{ mailQueueState(draft.state) }}</span>
        <nav class="mail-reader-navigation" aria-label="Draft navigation">
          <UButton
            icon="i-lucide-chevron-up"
            variant="ghost"
            color="neutral"
            :disabled="index <= 0"
            @click="adjacent(-1)"
            >Previous</UButton
          ><UButton
            icon="i-lucide-chevron-down"
            variant="ghost"
            color="neutral"
            :disabled="index < 0 || index >= rows.length - 1"
            @click="adjacent(1)"
            >Next</UButton
          ><UButton icon="i-lucide-x" variant="ghost" color="neutral" @click="close">Close</UButton>
        </nav>
      </div>
      <UAlert
        v-if="preview.error.value || error"
        color="error"
        :description="error || 'This message is no longer available. Refresh the list.'"
      />
      <article v-if="message" class="pane-scroll">
        <MailMessageHeader :message="message" />
        <div class="reader-body-content">
          <UAlert
            v-if="draft?.state === 'uncertain'"
            color="warning"
            title="Check delivery before sending again"
            description="Submission was interrupted. Check Sent or confirm with the recipient. This message will not be resent automatically."
          /><UAlert v-if="draft?.error" color="warning" :description="draft.error" /><UAlert
            v-if="draft?.warning"
            color="warning"
            :description="draft.warning"
          />
          <div v-if="message.attachments?.length" class="attachments">
            <span v-for="(file, i) in message.attachments" :key="i" class="composer-file"
              ><UIcon name="i-lucide-paperclip" />{{ file.filename }}
              <small class="muted">{{ Math.ceil(file.size / 1024) }} KB</small></span
            >
          </div>
          <MailMessageBody v-if="local" :text="message.text" /><MailHtmlView
            v-else-if="remote"
            :key="message.id"
            :message-id="remote.id"
            :text="message.text"
          />
        </div>
      </article>
      <div v-else-if="!preview.error.value" class="pane-empty">
        <UIcon name="i-lucide-mail-open" />
        <h2>{{ selected ? 'Loading message…' : 'Select a message' }}</h2>
        <p>
          {{
            queue === 'drafts'
              ? 'Choose a draft to preview it or continue writing.'
              : 'Choose an outgoing message to check its status.'
          }}
        </p>
      </div>
    </section>
  </div>
</template>
<style>
@media (width <=760px) {
  .reading-queue-item .mail-list-pane {
    display: none;
  }

  .reading-queue-item .mail-reader-pane {
    display: flex;
  }
}
</style>
