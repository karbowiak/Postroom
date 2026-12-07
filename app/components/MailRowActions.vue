<script setup lang="ts">
import type { RowSwipeAction } from '~/composables/useMailRowSwipe'

/** What letting go of a left swipe does, drawn behind the sliding row. */
defineProps<{ action?: RowSwipeAction }>()
</script>

<template>
  <span :class="['swipe-actions', action && `is-${action}`]" aria-hidden="true">
    <span class="swipe-action">
      <UIcon :name="action === 'junk' ? 'i-lucide-shield-alert' : 'i-lucide-archive'" />{{
        action === 'junk' ? 'Junk' : 'Archive'
      }}
    </span>
  </span>
</template>
