<script setup lang="ts">
import type { MailCollection } from '../../shared/mail-folders'
const props = defineProps<{ folder: string; collection?: string; queue?: string; files?: boolean }>()
const emit = defineEmits<{
  inbox: []
  all: []
  folders: []
  collection: [value: MailCollection]
  queue: [value: 'drafts' | 'outbox']
  files: []
}>()
const items = computed(() => [
  {
    id: 'inbox',
    label: 'Inbox',
    icon: 'i-lucide-inbox',
    active: !props.collection && !props.queue && !props.files && props.folder.toLowerCase() === 'inbox',
    run: () => emit('inbox'),
  },
  {
    id: 'all',
    label: 'All mail',
    icon: 'i-lucide-mails',
    active: !props.folder && !props.collection && !props.queue && !props.files,
    run: () => emit('all'),
  },
  {
    id: 'drafts',
    label: 'Drafts',
    icon: 'i-lucide-file-pen',
    active: props.queue === 'drafts',
    run: () => emit('queue', 'drafts'),
  },
  {
    id: 'sent',
    label: 'Sent',
    icon: 'i-lucide-send',
    active: props.collection === 'sent',
    run: () => emit('collection', 'sent'),
  },
  {
    id: 'archive',
    label: 'Archive',
    icon: 'i-lucide-archive',
    active: props.collection === 'archive',
    run: () => emit('collection', 'archive'),
  },
  {
    id: 'files',
    label: 'Files',
    icon: 'i-lucide-paperclip',
    active: !!props.files,
    run: () => emit('files'),
  },
])
</script>
<template>
  <nav class="mail-folder-rail" aria-label="Mailbox shortcuts">
    <UButton
      icon="i-lucide-panel-left"
      variant="ghost"
      color="neutral"
      aria-label="Show all folders"
      title="Show all folders"
      @click="emit('folders')"
    />
    <UButton
      v-for="item in items"
      :key="item.id"
      :icon="item.icon"
      :variant="item.active ? 'soft' : 'ghost'"
      :color="item.active ? 'primary' : 'neutral'"
      :aria-label="item.label"
      :aria-current="item.active ? 'page' : undefined"
      :title="item.label"
      @click="item.run"
    />
  </nav>
</template>
