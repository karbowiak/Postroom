<script setup lang="ts">
import { useId } from 'vue'
import AutosaveStatus from './AutosaveStatus.vue'
import type { AutosaveStatusSource } from '~/composables/useAutosave'

defineProps<{
  title: string
  description?: string
  headingId?: string
  titleHidden?: boolean
  form?: boolean
  /** Shows the save state of an autosaved group next to its title. */
  autosave?: AutosaveStatusSource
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
      <AutosaveStatus v-if="autosave" :autosave="autosave" />
      <slot name="actions" />
    </div>
    <div v-else-if="autosave" class="setting-group-head">
      <h2 :id="headingId || id" :class="titleHidden ? 'sr-only' : 'setting-group-title'">
        <slot name="title">{{ title }}</slot>
      </h2>
      <AutosaveStatus :autosave="autosave" />
    </div>
    <h2 v-else :id="headingId || id" :class="titleHidden ? 'sr-only' : 'setting-group-title'">
      <slot name="title">{{ title }}</slot>
    </h2>
    <!-- The rows form one rounded list under the heading. -->
    <div class="setting-group-body"><slot /></div>
  </section>
</template>
