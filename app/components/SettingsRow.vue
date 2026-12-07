<script setup lang="ts">
defineProps<{ title?: string; description?: string; stacked?: boolean; error?: string }>()

/** A row with one switch toggles it from anywhere on the row, so the target is the whole row. */
function toggleSwitch(event: MouseEvent) {
  const row = event.currentTarget as HTMLElement
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('button, a, input, select, textarea, label, [role="switch"]')) return
  const others = row.querySelectorAll(
    'a, select, textarea, button:not([role="switch"]), input:not([type="hidden"], [aria-hidden="true"])',
  )
  const switches = row.querySelectorAll<HTMLElement>('[role="switch"]:not([disabled])')
  if (!others.length && switches.length === 1) switches[0]!.click()
}
</script>

<template>
  <div class="setting-row" :class="{ 'setting-row-stacked': stacked }" @click="toggleSwitch">
    <div v-if="title !== undefined || description || $slots.title || $slots.description" class="setting-copy">
      <strong
        ><slot name="title">{{ title }}</slot></strong
      >
      <slot name="description"
        ><span v-if="description">{{ description }}</span></slot
      >
      <span v-if="error" class="setting-error" role="alert">{{ error }}</span>
    </div>
    <slot />
  </div>
</template>
