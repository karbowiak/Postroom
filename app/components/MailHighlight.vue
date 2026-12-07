<script setup lang="ts">
import { computed } from 'vue'
import type { MailHighlight } from '../../shared/mail-highlight'
import { highlightEventFields, highlightView, type HighlightAction } from '~/utils/mail-highlight'

/**
 * The facts a message carries, as one inset below its subject: the family's icon and colour, a title
 * line, a detail line and at most one action. A click outside the action opens the message.
 */
const props = defineProps<{ highlight: MailHighlight; referenceTime: number }>()
const emit = defineEmits<{ open: [event: MouseEvent]; action: [action: HighlightAction] }>()
const copy = useClipboardCopy()
const native = useNative()
const view = computed(() => highlightView(props.highlight, props.referenceTime))

type Button = { label: string; icon: string; aria?: string; run: () => void }
const button = computed<Button | null>(() => {
  const highlight = props.highlight
  if (highlight.kind === 'event' || highlight.kind === 'reservation') {
    const fields = highlightEventFields(highlight)
    return fields
      ? {
          label: 'Add to calendar',
          icon: 'i-lucide-calendar-plus',
          run: () => emit('action', { kind: 'calendar', fields }),
        }
      : null
  }
  // A validated sender link opens the carrier's tracking page; without one, the number can be copied.
  if (highlight.kind === 'shipment' && highlight.trackingUrl) {
    const url = highlight.trackingUrl
    return {
      label: 'Track package',
      icon: 'i-lucide-external-link',
      aria: `Track package on ${new URL(url).host}`,
      run: () => void native.openExternal(url),
    }
  }
  if (highlight.kind === 'shipment' && highlight.trackingNumber) {
    const number = highlight.trackingNumber
    return {
      label: number,
      icon: 'i-lucide-copy',
      aria: `Copy tracking number ${number}`,
      run: () => void copy(number, { success: 'Tracking number copied', icon: 'i-lucide-copy-check' }),
    }
  }
  const file = highlight.kind === 'documents' ? highlight.files[0] : undefined
  if (!file) return null
  return {
    label: 'Preview',
    icon: 'i-lucide-eye',
    aria: `Preview ${file.filename}`,
    run: () =>
      emit('action', {
        kind: 'preview',
        file: { index: file.partIndex, filename: file.filename, contentType: file.type, size: file.size },
      }),
  }
})
</script>

<template>
  <div :class="['mail-highlight', `tag-${view.color}`]" @click="emit('open', $event)">
    <span class="mail-highlight-icon" aria-hidden="true"><UIcon :name="view.icon" /></span>
    <span class="mail-highlight-text">
      <strong :title="view.title">{{ view.title }}</strong>
      <span class="mail-highlight-detail"
        >{{ view.detail
        }}<template v-if="view.note"
          ><template v-if="view.detail"> · </template
          ><span :class="['mail-highlight-note', { 'is-warn': view.warn }]">{{ view.note }}</span></template
        ></span
      >
    </span>
    <UButton
      v-if="button"
      class="mail-highlight-action"
      variant="ghost"
      color="primary"
      size="sm"
      :trailing-icon="button.icon"
      :aria-label="button.aria || button.label"
      @pointerdown.stop
      @click.stop="button.run()"
      ><span class="mail-highlight-action-label">{{ button.label }}</span></UButton
    >
  </div>
</template>

<style scoped>
@layer postroom {
  /* One inset of about two text lines, so a highlight barely changes the card's height. */
  .mail-highlight {
    display: flex;
    gap: 10px;
    align-items: center;
    min-width: 0;
    padding: 6px 6px 6px 8px;
    cursor: pointer;
    background: color-mix(in oklab, var(--subtle) 70%, transparent);
    border: 1px solid var(--line);
    border-radius: var(--radius-row);
  }

  .mail-highlight-icon {
    display: grid;
    flex-shrink: 0;
    place-items: center;
    width: 28px;
    height: 28px;
    color: var(--tag-fg);
    background: color-mix(in sRGB, var(--tag-fg) 14%, transparent);
    border-radius: 8px;
  }

  .mail-highlight-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }

  .mail-highlight-text strong,
  .mail-highlight-detail {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mail-highlight-text strong {
    font-size: var(--text-small);
    font-weight: 600;
    line-height: 19px;
    color: var(--ui-text-highlighted);
  }

  .mail-highlight-detail {
    font-size: var(--text-meta);
    font-variant-numeric: tabular-nums;
    line-height: 18px;
    color: var(--muted);
  }

  .mail-highlight-note.is-warn {
    font-weight: 600;
    color: var(--ui-warning);
  }

  .mail-highlight-action {
    flex-shrink: 1;
    min-width: 0;
    max-width: 45%;
  }

  .mail-highlight-action-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* On a narrow card the action keeps only its icon and the facts keep the width. */
  @container (width < 440px) {
    .mail-highlight-action-label {
      display: none;
    }
  }
}
</style>
