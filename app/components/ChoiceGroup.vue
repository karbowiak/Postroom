<script setup lang="ts" generic="T extends string">
import { RadioGroupRoot } from 'reka-ui'

defineProps<{ label: string; modelValue: T }>()
const emit = defineEmits<{ 'update:modelValue': [value: T] }>()
</script>

<template>
  <RadioGroupRoot
    :aria-label="label"
    :model-value="modelValue"
    @update:model-value="emit('update:modelValue', $event as T)"
  >
    <slot />
  </RadioGroupRoot>
</template>
