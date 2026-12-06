<script setup lang="ts">
import { personHue, personInitials } from '~/utils/people'
defineProps<{
  name: string
  hueKey?: string
  photo?: string
  size?: 'sm' | 'lg'
  loading?: 'lazy' | 'eager'
}>()
</script>
<template>
  <span
    class="avatar"
    :class="{ 'avatar-lg': size === 'lg', 'avatar-photo': photo }"
    :style="personHue(hueKey ?? name)"
  >
    <img v-if="photo" :src="photo" alt="" :loading="loading" />
    <template v-else>{{ personInitials(name) }}</template>
  </span>
</template>
