<script setup lang="ts">
import { computed, resolveComponent } from 'vue'
const props = defineProps<{
  label: string
  icon: string
  tone: string
  value: string | number
  detail?: string
  size?: 'compact' | 'default' | 'card'
  to?: string
}>()
const root = computed(() =>
  props.to ? resolveComponent('NuxtLink') : props.size === 'card' ? 'section' : 'div',
)
</script>
<template>
  <component
    :is="root"
    :to="to"
    :class="[
      'stat-tile',
      'tone-' + tone,
      { 'stat-compact': size === 'compact', 'card stat-card': size === 'card', 'stat-link': to },
    ]"
  >
    <span class="stat-label"><UIcon :name="icon" />{{ label }}</span>
    <strong class="stat-value">{{ value }}</strong>
    <span v-if="detail || $slots.detail" class="stat-detail"
      ><slot name="detail">{{ detail }}</slot></span
    >
    <slot />
  </component>
</template>
