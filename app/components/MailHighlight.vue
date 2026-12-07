<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue'
import type { MailCardPhoto, MailHighlight } from '../../shared/mail-highlight'
import { highlightEventFields, highlightView, type HighlightAction } from '~/utils/mail-highlight'

/**
 * The facts a message carries, as one inset below its subject: the family's icon and colour, a title
 * line, a detail line and at most one action. A click outside the action opens the message.
 */
const props = defineProps<{ highlight: MailHighlight; referenceTime: number; messageId: number }>()
const emit = defineEmits<{ open: [event: MouseEvent]; action: [action: HighlightAction] }>()
const copy = useClipboardCopy()
const native = useNative()
const view = computed(() => highlightView(props.highlight, props.referenceTime))
const mapId = computed(() => {
  const highlight = props.highlight
  if (highlight.kind === 'event' || highlight.kind === 'reservation') return highlight.mapImageId
  return undefined
})
const mapSlot = useTemplateRef<HTMLElement>('mapSlot')
const requestedMap = ref('')
const failedMap = ref('')
const failedPhotos = ref(new Set<string>())
const imageUrl = (id: string) => `/api/mail/${props.messageId}/card-image/${id}`
const mapUrl = computed(() => (mapId.value ? imageUrl(mapId.value) : ''))

// Reserve the picture on the server. Request tiles only once the card enters the visible list.
watch(
  [mapSlot, mapUrl],
  ([element, url], _, cleanup) => {
    if (!element || !url || requestedMap.value === url) return
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      requestedMap.value = url
      observer.disconnect()
    })
    observer.observe(element)
    cleanup(() => observer.disconnect())
  },
  { flush: 'post' },
)

function previewPhoto({ index, filename, contentType, size }: MailCardPhoto) {
  emit('action', { kind: 'preview', file: { index, filename, contentType, size } })
}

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
    <div class="mail-highlight-line">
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
    <div v-if="highlight.photos?.items.length" class="mail-highlight-photos">
      <button
        v-for="photo in highlight.photos.items"
        :key="photo.id"
        type="button"
        class="mail-highlight-photo"
        :aria-label="`Preview ${photo.filename}`"
        :title="photo.filename"
        @pointerdown.stop
        @click.stop="previewPhoto(photo)"
      >
        <img
          v-if="!failedPhotos.has(photo.id)"
          :src="imageUrl(photo.id)"
          width="48"
          height="48"
          alt=""
          loading="lazy"
          decoding="async"
          @error="failedPhotos.add(photo.id)"
        />
        <UIcon v-else name="i-lucide-image" aria-hidden="true" />
      </button>
      <span
        v-if="highlight.photos.more"
        class="mail-highlight-photo-count"
        :aria-label="`${highlight.photos.more} more photo attachments`"
        >+{{ highlight.photos.more }}</span
      >
    </div>
    <button
      v-if="mapUrl && failedMap !== mapUrl"
      ref="mapSlot"
      type="button"
      class="mail-highlight-map"
      :aria-label="`Open event details for ${view.title}`"
      @pointerdown.stop
      @click.stop="button?.run()"
    >
      <img
        v-if="requestedMap === mapUrl"
        :src="mapUrl"
        width="256"
        height="144"
        alt="Map © OpenStreetMap contributors, ODbL"
        decoding="async"
        @error="failedMap = mapUrl"
      />
      <UIcon v-else name="i-lucide-map-pin" aria-hidden="true" />
    </button>
  </div>
</template>

<style scoped>
@layer postroom {
  /* One inset of about two text lines, so a highlight barely changes the card's height. */
  .mail-highlight {
    min-width: 0;
    padding: 6px 6px 6px 8px;
    cursor: pointer;
    background: color-mix(in oklab, var(--subtle) 70%, transparent);
    border: 1px solid var(--line);
    border-radius: var(--radius-row);
  }

  .mail-highlight-line {
    display: flex;
    gap: 10px;
    align-items: center;
  }

  .mail-highlight-photos {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    align-items: center;
    margin-block-start: 6px;
  }

  .mail-highlight-photo,
  .mail-highlight-map {
    display: grid;
    place-items: center;
    color: var(--muted);
    cursor: pointer;
    background: var(--subtle);
    border-radius: var(--radius-row);
  }

  .mail-highlight-photo:is(:hover, :focus-visible),
  .mail-highlight-map:is(:hover, :focus-visible) {
    outline: 2px solid var(--ui-primary);
    outline-offset: 1px;
  }

  .mail-highlight-photo {
    width: 48px;
    height: 48px;
    overflow: hidden;
  }

  .mail-highlight-photo img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .mail-highlight-photo-count {
    padding-inline: 4px;
    font-size: var(--text-meta);
    color: var(--muted);
  }

  .mail-highlight-map {
    width: min(100%, 256px);
    aspect-ratio: 16 / 9;
    margin-block-start: 6px;
    overflow: hidden;
  }

  .mail-highlight-map img {
    width: 100%;
    height: auto;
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
