<script setup lang="ts">
import { ref } from 'vue'
defineProps<{ recurring: boolean; busy?: boolean; confirmLabel?: string }>()
const emit = defineEmits<{ delete: [occurrence: boolean]; cancel: [] }>()
const confirming = ref(false)
function begin() {
  confirming.value = true
}
function cancel() {
  confirming.value = false
  emit('cancel')
}
</script>
<template>
  <slot v-if="!confirming" name="trigger" :begin="begin" />
  <template v-else>
    <slot name="prompt" />
    <UButton
      v-if="recurring"
      size="sm"
      color="error"
      variant="soft"
      :loading="busy"
      @click="emit('delete', true)"
      >This occurrence</UButton
    >
    <UButton size="sm" color="error" :loading="busy" @click="emit('delete', false)">{{
      recurring ? 'Whole series' : confirmLabel || 'Confirm delete'
    }}</UButton>
    <UButton size="sm" variant="ghost" color="neutral" @click="cancel">Cancel</UButton>
  </template>
</template>
