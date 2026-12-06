<script setup lang="ts">
import { useId } from 'vue'

defineProps<{
  title: string
  description?: string
  headingId?: string
  titleHidden?: boolean
  form?: boolean
}>()
const id = useId()
</script>

<template>
  <section class="setting-group" :class="{ 'settings-form': form }" :aria-labelledby="headingId || id">
    <div v-if="description || $slots.actions" class="settings-section-heading">
      <div>
        <h2 :id="headingId || id" :class="titleHidden ? 'sr-only' : 'setting-group-title'">
          <slot name="title">{{ title }}</slot>
        </h2>
        <p v-if="description" class="muted">{{ description }}</p>
      </div>
      <slot name="actions" />
    </div>
    <h2 v-else :id="headingId || id" :class="titleHidden ? 'sr-only' : 'setting-group-title'">
      <slot name="title">{{ title }}</slot>
    </h2>
    <slot />
  </section>
</template>
