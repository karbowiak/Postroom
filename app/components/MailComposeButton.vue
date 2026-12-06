<script setup lang="ts">
/**
 * Compose as a floating action button in the bottom corner of the message list, clear of the reader.
 * Phones keep the Compose button in the top bar, so this one shows from tablet width up.
 */
defineProps<{
  busy?: boolean
  /** Over the whole view, for Files, Drafts and Outbox, which have no message list column. */
  fixed?: boolean
}>()
const emit = defineEmits<{ compose: [] }>()
</script>

<template>
  <UTooltip text="Compose message" :content="{ side: 'left' }">
    <UButton
      :class="['mail-compose-fab', { 'is-fixed': fixed }]"
      icon="i-lucide-square-pen"
      size="xl"
      aria-label="Compose message"
      :loading="busy"
      @click="emit('compose')"
    />
  </UTooltip>
</template>

<style scoped>
@layer postroom {
  .mail-compose-fab {
    position: absolute;
    right: 16px;
    bottom: 16px;
    z-index: 3;
    justify-content: center;
    width: 52px;
    height: 52px;
    border-radius: 50%;
    box-shadow:
      0 6px 18px -6px color-mix(in oklab, var(--accent) 60%, transparent),
      0 2px 6px rgb(0 0 0 / 18%);
  }

  /* Clear of the status bar at the bottom of the window. */
  .mail-compose-fab.is-fixed {
    position: fixed;
    right: 28px;
    bottom: 52px;
  }

  @media (width < 700px) {
    .mail-compose-fab {
      display: none;
    }
  }
}
</style>
