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
    /** Replaces the range, for lists that page by cursor and have no total. */
    label?: string
  }>(),
  { pageSize: 50, previousLabel: 'Previous page', nextLabel: 'Next page', label: undefined },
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
    <span v-if="label" class="muted">{{ label }}</span>
    <span v-else class="muted"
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
