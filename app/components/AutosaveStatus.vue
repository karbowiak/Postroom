<script setup lang="ts">
import { computed } from 'vue'
import type { AutosaveStatusSource } from '~/composables/useAutosave'

const props = defineProps<{ autosave: AutosaveStatusSource }>()
const state = computed(() => props.autosave.state.value)
</script>

<template>
  <span class="autosave-status" :class="`autosave-${state}`" role="status" aria-live="polite">
    <template v-if="state === 'saving'"
      ><UIcon name="i-lucide-loader-circle" class="animate-spin" />Saving…</template
    >
    <template v-else-if="state === 'saved'"><UIcon name="i-lucide-check" />Saved</template>
    <template v-else-if="state === 'error'"
      ><UIcon name="i-lucide-circle-alert" /><span>{{ autosave.error.value }}</span
      ><UButton size="xs" variant="soft" color="error" @click="autosave.retry()">Retry</UButton></template
    >
  </span>
</template>
