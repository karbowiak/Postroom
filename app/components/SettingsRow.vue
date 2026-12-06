<script setup lang="ts">
defineProps<{ title?: string; description?: string; stacked?: boolean; error?: string }>()
</script>

<template>
  <div class="setting-row" :class="{ 'setting-row-stacked': stacked }">
    <div v-if="title !== undefined || description || $slots.description" class="setting-copy">
      <strong>{{ title }}</strong>
      <slot name="description"
        ><span v-if="description">{{ description }}</span></slot
      >
      <span v-if="error" class="setting-error" role="alert">{{ error }}</span>
    </div>
    <slot />
  </div>
</template>
