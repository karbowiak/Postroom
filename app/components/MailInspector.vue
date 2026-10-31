<script setup lang="ts">
const props = defineProps<{ messageId: number | null }>()
const open = defineModel<boolean>('open', { default: false })
const tab = ref('headers')
const data = ref<any>(null)
const loading = ref(false)
const error = ref('')
const tabs = [
  { label: 'Headers', value: 'headers' },
  { label: 'Original HTML', value: 'html' },
  { label: 'Safe HTML', value: 'sanitizedHtml' },
  { label: 'Text', value: 'text' },
  { label: 'MIME attachments', value: 'attachments' },
]
let generation = 0
watch(
  [open, () => props.messageId],
  async () => {
    if (!open.value || !props.messageId) return
    const current = ++generation
    data.value = null
    loading.value = true
    error.value = ''
    try {
      const response = await $fetch<any>(`/api/mail/${props.messageId}/inspect`)
      if (current === generation) data.value = response
    } catch (e: any) {
      if (current === generation) error.value = e.data?.message || 'Could not load message source.'
    } finally {
      if (current === generation) loading.value = false
    }
  },
  { immediate: true },
)
const source = computed(() =>
  tab.value === 'attachments'
    ? JSON.stringify(data.value?.attachments, null, 2)
    : data.value?.[tab.value] || '(Empty)',
)
</script>
<template>
  <PostroomModal
    v-model:open="open"
    title="Inspect message"
    description="Original source and the sanitized view. Source is shown as text."
    :ui="{ content: 'mail-inspect-panel', header: 'mail-inspect-header' }"
    ><template #title
      ><span class="mail-inspect-heading"><UIcon name="i-lucide-code-xml" />Inspect message</span></template
    ><template #body
      ><div class="mail-inspect-tools">
        <USelect v-model="tab" :items="tabs" aria-label="Source view" /><UButton
          :href="`/api/mail/${messageId}/original`"
          external
          icon="i-lucide-download"
          variant="soft"
          color="neutral"
          >Download .eml</UButton
        >
      </div>
      <p v-if="loading" class="muted" role="status">Loading original message…</p>
      <UAlert v-else-if="error" color="error" :description="error" />
      <pre v-else class="mail-source-code" tabindex="0">{{ source }}</pre>
    </template></PostroomModal
  >
</template>
<style>
.mail-inspect-panel {
  width: min(1100px, calc(100vw - 24px));
  max-width: 1100px;
}

.mail-inspect-tools {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.mail-source-code {
  max-height: 65vh;
  padding: 16px;
  overflow: auto;
  font-family: monospace;
  font-size: 13px;
  line-height: 1.6;
  color: var(--ui-text);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  background: var(--subtle);
  border-radius: var(--radius-row);
}

.mail-inspect-header {
  background: linear-gradient(180deg, color-mix(in oklab, var(--accent) 9%, transparent), transparent);
}

.mail-inspect-heading {
  display: flex;
  gap: 12px;
  align-items: center;
  font-size: 16px;
  font-weight: 600;
}

.mail-inspect-heading > .iconify {
  box-sizing: content-box;
  width: 19px;
  height: 19px;
  padding: 7px;
  color: var(--on-accent);
  background: var(--grad);
  border-radius: 9px;
  box-shadow: 0 6px 16px -8px var(--glow);
}
</style>
