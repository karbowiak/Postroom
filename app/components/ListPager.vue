<script setup lang="ts">
withDefaults(
  defineProps<{
    offset: number
    pageSize?: number
    total: number
    hasNext: boolean
    disabled?: boolean
    previousLabel?: string
    nextLabel?: string
  }>(),
  { pageSize: 50, previousLabel: 'Previous page', nextLabel: 'Next page' },
)
const emit = defineEmits<{ previous: []; next: [] }>()
</script>
<template>
  <div class="pane-footer">
    <UButton
      icon="i-lucide-chevron-left"
      :aria-label="previousLabel"
      variant="ghost"
      color="neutral"
      :disabled="!offset || disabled"
      @click="emit('previous')"
    />
    <span class="muted"
      >{{ offset + 1 }}–{{ Math.min(offset + pageSize, total) }} of {{ total.toLocaleString('en-GB') }}</span
    >
    <UButton
      icon="i-lucide-chevron-right"
      :aria-label="nextLabel"
      variant="ghost"
      color="neutral"
      :disabled="!hasNext || disabled"
      @click="emit('next')"
    />
  </div>
</template>
