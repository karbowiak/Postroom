<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'
import type { FolderSource } from '~/utils/folders'

/** Create a folder (optionally inside `folder`), rename `folder`, or delete it with its subfolders. */
export type FolderDialogMode = 'create' | 'rename' | 'delete'

const props = defineProps<{
  mode: FolderDialogMode
  folder?: FolderSource | null
  boxes: FolderSource[]
  /** The account the folder belongs to, when there are several. */
  mailAccountId?: number
}>()
const emit = defineEmits<{ done: [path: string | null] }>()
const open = defineModel<boolean>('open', { default: false })
const toast = useToast()
const name = ref('')
const busy = ref(false)
const error = ref('')

const delimiter = computed(
  () => props.folder?.delimiter || props.boxes.find(box => box.delimiter)?.delimiter || '/',
)
const parentPath = computed(() => {
  if (props.mode === 'create') return props.folder?.path || ''
  const path = props.folder?.path || ''
  const index = path.lastIndexOf(delimiter.value)
  return index >= 0 ? path.slice(0, index) : ''
})
const target = computed(() =>
  parentPath.value ? `${parentPath.value}${delimiter.value}${name.value.trim()}` : name.value.trim(),
)
/** The folder and everything below it, for the delete summary. */
const affected = computed(() => {
  const path = props.folder?.path
  if (!path) return []
  return props.boxes.filter(box => box.path === path || box.path.startsWith(path + delimiter.value))
})
const messages = computed(() => affected.value.reduce((sum, box) => sum + (box.indexed || 0), 0))
const title = computed(() =>
  props.mode === 'create'
    ? props.folder
      ? `New folder in ${props.folder.name}`
      : 'New folder'
    : props.mode === 'rename'
      ? `Rename ${props.folder?.name}`
      : `Delete ${props.folder?.name}?`,
)
const invalid = computed(() => {
  const value = name.value.trim()
  if (props.mode === 'delete') return ''
  if (!value) return 'Enter a name.'
  if (value.includes(delimiter.value)) return `Folder names cannot contain “${delimiter.value}”.`
  if (/^inbox$/i.test(target.value)) return 'Inbox already exists.'
  if (props.boxes.some(box => box.path.toLowerCase() === target.value.toLowerCase())) {
    return 'A folder with this name already exists here.'
  }
  return ''
})

watch(open, value => {
  if (!value) return
  name.value = props.mode === 'rename' ? props.folder?.name || '' : ''
  error.value = ''
})

async function submit() {
  if (invalid.value || busy.value) return
  busy.value = true
  error.value = ''
  const path = props.folder?.path || ''
  try {
    const body =
      props.mode === 'create'
        ? { action: 'create', path: target.value }
        : props.mode === 'rename'
          ? { action: 'rename', path, destination: target.value }
          : { action: 'delete', path }
    const result = await $fetch<{ moved?: number }>('/api/mail/folders', {
      method: 'POST',
      body: { ...body, mailAccountId: props.mailAccountId },
    })
    toast.add({
      title:
        props.mode === 'create'
          ? `${name.value.trim()} created`
          : props.mode === 'rename'
            ? `Renamed to ${name.value.trim()}`
            : `${props.folder?.name} deleted`,
      description: result.moved
        ? `${result.moved.toLocaleString('en-GB')} messages moved to Trash.`
        : undefined,
    })
    open.value = false
    emit('done', props.mode === 'delete' ? null : target.value)
  } catch (e) {
    error.value = requestErrorMessage(e, 'The mail server refused this change.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <PostroomModal v-model:open="open" :title="title" close :ui="{ content: 'max-w-md' }">
    <template #body>
      <form id="folder-dialog-form" class="folder-dialog" @submit.prevent="submit">
        <template v-if="mode === 'delete'">
          <p>
            <template v-if="affected.length > 1"
              >This deletes {{ folder?.name }} and its {{ affected.length - 1 }}
              {{ affected.length === 2 ? 'subfolder' : 'subfolders' }} on your mail server.</template
            ><template v-else>This deletes the folder on your mail server.</template>
          </p>
          <p class="muted">
            {{
              messages
                ? `Its ${messages.toLocaleString('en-GB')} ${messages === 1 ? 'message moves' : 'messages move'} to Trash first, so nothing is lost.`
                : 'It has no messages.'
            }}
          </p>
        </template>
        <template v-else>
          <UFormField label="Name" :error="name && invalid ? invalid : undefined">
            <UInput v-model="name" autofocus maxlength="200" class="w-full" placeholder="Projects" />
          </UFormField>
          <p v-if="parentPath" class="muted folder-dialog-path">
            <UIcon name="i-lucide-folder" />{{ target || parentPath + delimiter + '…' }}
          </p>
        </template>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
      </form>
    </template>
    <template #footer>
      <div class="folder-dialog-actions">
        <UButton variant="ghost" color="neutral" @click="open = false">Cancel</UButton>
        <UButton
          type="submit"
          form="folder-dialog-form"
          :color="mode === 'delete' ? 'error' : 'primary'"
          :loading="busy"
          :disabled="!!invalid"
          >{{ mode === 'create' ? 'Create folder' : mode === 'rename' ? 'Rename' : 'Delete folder' }}</UButton
        >
      </div>
    </template>
  </PostroomModal>
</template>

<style scoped>
.folder-dialog {
  display: grid;
  gap: 12px;
  font-size: var(--text-small);
  line-height: 1.5;
}

.folder-dialog-path {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: var(--text-meta);
  word-break: break-all;
}

.folder-dialog-actions {
  display: flex;
  flex: 1;
  gap: 8px;
  justify-content: flex-end;
}
</style>
