<script setup lang="ts">
import { computed, ref } from 'vue'
import { fileAttachments, type MailAttachment } from '../../shared/mail'
import { mailFilePreview } from '../../shared/mail-files'
import { attachmentUrl, formatFileSize } from '~/utils/files'
import type { PreviewFile } from './AttachmentPreview.vue'

const props = defineProps<{ messageId: number; files: (MailAttachment & { index: number })[] }>()
// Inline images show in the body, so only real files get a chip.
const visible = computed(() => fileAttachments(props.files))
const previewing = ref<PreviewFile | null>(null)
const open = ref(false)
function show(file: MailAttachment & { index: number }) {
  previewing.value = { ...file, messageId: props.messageId }
  open.value = true
}
</script>
<template>
  <ul v-if="visible.length" class="attachments" aria-label="Attachments">
    <li v-for="file in visible" :key="file.index" class="attachment-chip">
      <UButton
        v-if="mailFilePreview(file.contentType, file.filename)"
        icon="i-lucide-eye"
        variant="soft"
        color="neutral"
        :aria-label="`Preview ${file.filename}`"
        @click="show(file)"
        >{{ file.filename }} <span class="muted">{{ formatFileSize(file.size) }}</span></UButton
      >
      <UButton
        v-else
        :href="attachmentUrl(messageId, file.index)"
        icon="i-lucide-paperclip"
        variant="soft"
        color="neutral"
        external
        >{{ file.filename }} <span class="muted">{{ formatFileSize(file.size) }}</span></UButton
      >
      <UButton
        v-if="mailFilePreview(file.contentType, file.filename)"
        :href="attachmentUrl(messageId, file.index)"
        icon="i-lucide-download"
        variant="ghost"
        color="neutral"
        :aria-label="`Download ${file.filename}`"
        :title="`Download ${file.filename}`"
        external
      />
    </li>
  </ul>
  <AttachmentPreview v-model:open="open" :file="previewing" />
</template>
<style>
.attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0;
  list-style: none;
}

.attachment-chip {
  display: inline-flex;
  min-width: 0;
  max-width: 100%;
}

.attachment-chip > :first-child {
  min-width: 0;
}
</style>
