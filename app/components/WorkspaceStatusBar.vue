<script setup lang="ts">
import type { WorkspaceStatus } from '~/types/api'

const props = defineProps<{ status?: WorkspaceStatus }>()
const live = useWorkspaceStore()
const activeRun = computed(() => props.status?.runs.find(run => run.status === 'running'))
const latestDav = computed(() =>
  props.status?.runs.find(run => ['groupware', 'nextcloud'].includes(run.source)),
)
// The first browser connection (also during server rendering) counts as live, so the status bar
// doesn't change width the moment it lands; a failure shows as reconnecting.
const mailLiveHealthy = computed(
  () => props.status?.mail.live.idling && ['live', 'connecting'].includes(live.socketState),
)
const mailLiveLabel = computed(() =>
  mailLiveHealthy.value
    ? 'Mail live'
    : live.socketState === 'reconnecting'
      ? 'Mail updates reconnecting'
      : props.status?.mail.live.state === 'polling'
        ? 'Mail polling'
        : props.status?.mail.live.connected
          ? 'Mail connected'
          : `Mail ${props.status?.mail.live.state || 'connecting'}`,
)
const mailLiveTitle = computed(
  () =>
    `IMAP: ${props.status?.mail.live.state || 'connecting'} · Browser updates: ${live.socketState}. Inbox and viewed folders listen for changes; all folders reconcile every five minutes.`,
)
</script>

<template>
  <footer class="statusbar" aria-label="Index and connection status">
    <span
      :class="[
        'status-item',
        {
          'status-error': status?.mail.live.state === 'error' || status?.mail.live.state === 'disconnected',
          'status-busy': !mailLiveHealthy,
        },
      ]"
      :title="mailLiveTitle"
      ><span class="status-dot" />{{ mailLiveLabel }}</span
    >
    <span
      :class="[
        'status-item',
        {
          'status-error': status?.groupware?.configured && latestDav?.status === 'error',
          'status-busy': status?.groupware?.configured && latestDav?.status === 'running',
        },
      ]"
      ><span class="status-dot" />{{ status?.groupware?.label || 'Groupware' }}
      {{
        !status?.groupware?.configured
          ? 'not connected'
          : latestDav?.status === 'error'
            ? 'error'
            : latestDav?.status === 'running'
              ? 'syncing'
              : latestDav?.status === 'success'
                ? 'synced'
                : 'waiting'
      }}</span
    >
    <span class="status-item"
      ><UIcon
        :name="activeRun ? 'i-lucide-refresh-cw' : 'i-lucide-database'"
        :class="{ 'animate-spin': activeRun }"
      />{{ status?.mail.messages.toLocaleString('en-GB') || 0 }} /
      {{ status?.mail.remoteMessages.toLocaleString('en-GB') || 0 }} mails</span
    >
    <NuxtLink to="/activity" class="status-item"
      ><UIcon name="i-lucide-brain-circuit" />{{ status?.embeddings.queue.done.toLocaleString('en-GB') || 0 }}
      embedded ·
      {{
        (
          (status?.embeddings.queue.queued || 0) +
          (status?.embeddings.queue.running || 0) +
          (status?.embeddings.queue.retry || 0)
        ).toLocaleString('en-GB')
      }}
      queued<template v-if="status?.embeddings.queue.failed">
        · {{ status.embeddings.queue.failed }} failed</template
      ></NuxtLink
    >
    <span class="status-item"><span class="status-dot" />MCP ready</span>
  </footer>
</template>
