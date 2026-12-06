<script setup lang="ts">
/**
 * Compose as a floating action button in the bottom-right corner of the right-hand pane: the reader,
 * the Drafts and Outbox preview, or Files. That pane's scroll area keeps room for it, so the message
 * list is never covered. Phones keep the Compose button in the top bar, so this one shows from tablet
 * width up.
 */
defineProps<{
  busy?: boolean
  /** A labelled button in a pane header, where a corner button would cover row actions (Files). */
  inline?: boolean
}>()
const emit = defineEmits<{ compose: [] }>()
</script>

<template>
  <UButton
    v-if="inline"
    class="mail-compose-inline"
    icon="i-lucide-square-pen"
    size="sm"
    :loading="busy"
    @click="emit('compose')"
    >Compose</UButton
  >
  <UTooltip v-else text="Compose message" :content="{ side: 'left' }">
    <UButton
      class="mail-compose-fab"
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

  .mail-compose-inline {
    flex-shrink: 0;
    margin-left: auto;
  }

  @media (width < 700px) {
    .mail-compose-fab,
    .mail-compose-inline {
      display: none;
    }
  }
}
</style>
