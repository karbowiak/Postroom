<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { mailFilePreview } from '../../shared/mail-files'
import { attachmentUrl, formatFileSize } from '~/utils/files'

export type PreviewFile = {
  messageId: number
  index: number
  filename: string
  contentType: string
  size: number
}
const props = defineProps<{ file: PreviewFile | null }>()
const open = defineModel<boolean>('open', { default: false })
const kind = computed(() =>
  props.file ? mailFilePreview(props.file.contentType, props.file.filename) : null,
)
const download = computed(() => (props.file ? attachmentUrl(props.file.messageId, props.file.index) : ''))
const preview = computed(() =>
  props.file ? attachmentUrl(props.file.messageId, props.file.index, true) : '',
)
const failed = ref(false)
watch(preview, () => {
  failed.value = false
})
</script>
<template>
  <PostroomModal
    v-model:open="open"
    close
    :title="file?.filename || 'Preview'"
    :description="file ? `${formatFileSize(file.size)} · ${file.contentType}` : undefined"
    :ui="{
      content: 'attachment-preview',
      body: 'attachment-preview-body',
      title: 'attachment-preview-title',
    }"
  >
    <template #body>
      <iframe
        v-if="file && kind === 'pdf'"
        :key="preview"
        :src="preview"
        :title="`Preview of ${file.filename}`"
        class="attachment-preview-frame"
      />
      <img
        v-else-if="file && kind === 'image' && !failed"
        :key="preview"
        :src="preview"
        :alt="file.filename"
        class="attachment-preview-image"
        @error="failed = true"
      />
      <div v-else class="pane-empty">
        <UIcon mode="svg" name="i-lucide-file-x" />
        <h2>No preview</h2>
        <p>{{ failed ? 'This image could not be shown.' : 'This file type cannot be previewed.' }}</p>
      </div>
    </template>
    <template #footer>
      <div v-if="file" class="attachment-preview-actions">
        <UButton
          v-if="kind && !failed"
          :href="preview"
          target="_blank"
          rel="noopener"
          icon="i-lucide-external-link"
          variant="soft"
          color="neutral"
          external
          >Open in new tab</UButton
        >
        <UButton :href="download" icon="i-lucide-download" external>Download</UButton>
      </div>
    </template>
  </PostroomModal>
</template>
<style>
.attachment-preview {
  width: min(1000px, calc(100vw - 32px));
  max-width: none;
  height: min(900px, calc(100dvh - 32px));
}

.attachment-preview-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-preview-body {
  display: flex;
  flex: 1;
  min-height: 0;
  padding: 0;
  background: var(--ui-bg-muted);
}

.attachment-preview-body > .pane-empty {
  flex: 1;
}

.attachment-preview-frame {
  flex: 1;
  width: 100%;
  min-height: 0;
  border: 0;
}

.attachment-preview-image {
  max-width: 100%;
  max-height: 100%;
  margin: auto;
  object-fit: contain;
}

.attachment-preview-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
  width: 100%;
}
</style>
