<script setup lang="ts" generic="T extends string">
defineProps<{
  items: readonly { label: string; value: T; icon?: string; class?: string }[]
  label: string
  modelValue: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: T] }>()
</script>

<template>
  <div class="segmented" role="group" :aria-label="label">
    <button
      v-for="item in items"
      :key="item.value"
      type="button"
      :class="[item.class, { active: modelValue === item.value }]"
      :aria-pressed="modelValue === item.value"
      @click="emit('update:modelValue', item.value)"
    >
      <slot name="item" :item="item"><UIcon v-if="item.icon" :name="item.icon" />{{ item.label }}</slot>
    </button>
  </div>
</template>
