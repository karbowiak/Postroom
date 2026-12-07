<script setup lang="ts">
import { ref } from 'vue'
import { paneLimits, type ResizablePane } from '~/composables/usePaneWidths'

/**
 * A drag handle on the right edge of a pane. Drag it, or focus it and use the arrow keys; a
 * double-click returns the pane to its default width.
 */
const props = defineProps<{
  pane: ResizablePane
  label: string
  /** The pane being resized, measured when a drag starts. */
  target: HTMLElement | null | undefined
}>()
const emit = defineEmits<{ resize: [width: number]; reset: [] }>()

const limits = paneLimits[props.pane]
const width = ref<number>(limits.fallback)
const dragging = ref(false)
let start: { x: number; width: number; pointer: number; scale: number } | undefined

/** The pane's width in CSS pixels; the interface size zooms the page, so screen pixels differ. */
function measure() {
  if (props.target) width.value = props.target.offsetWidth
  return width.value
}
/** Screen pixels per CSS pixel under the interface size zoom. */
function zoom() {
  const target = props.target
  return target?.offsetWidth ? target.getBoundingClientRect().width / target.offsetWidth : 1
}
function resize(next: number) {
  width.value = Math.round(Math.min(limits.max, Math.max(limits.min, next)))
  emit('resize', width.value)
}
function begin(event: PointerEvent) {
  if (event.button !== 0) return
  start = { x: event.clientX, width: measure(), pointer: event.pointerId, scale: zoom() }
  dragging.value = true
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  event.preventDefault()
}
function move(event: PointerEvent) {
  if (start?.pointer === event.pointerId) resize(start.width + (event.clientX - start.x) / start.scale)
}
function end(event: PointerEvent) {
  if (start?.pointer !== event.pointerId) return
  start = undefined
  dragging.value = false
}
function key(event: KeyboardEvent) {
  const step = event.shiftKey ? 48 : 16
  const next = {
    ArrowLeft: measure() - step,
    ArrowRight: measure() + step,
    Home: limits.min,
    End: limits.max,
  }[event.key]
  if (next === undefined) return
  event.preventDefault()
  resize(next)
}
</script>

<template>
  <div
    :class="['pane-resizer', { 'is-dragging': dragging }]"
    role="separator"
    aria-orientation="vertical"
    :aria-label="label"
    :aria-valuemin="limits.min"
    :aria-valuemax="limits.max"
    :aria-valuenow="width"
    tabindex="0"
    @pointerdown="begin"
    @pointermove="move"
    @pointerup="end"
    @pointercancel="end"
    @lostpointercapture="end"
    @dblclick="emit('reset')"
    @keydown="key"
    @focus="measure"
  />
</template>

<style>
/* An 8px strip over the pane edge: invisible until hovered, focused or dragged. */
.pane-resizer {
  position: relative;
  z-index: 3;
  display: none;
  flex: none;
  width: 8px;
  touch-action: none;
  cursor: col-resize;
}

.pane-resizer::after {
  position: absolute;
  inset: 8px 3px;
  content: '';
  border-radius: 2px;
  transition: background var(--duration-fast) var(--ease-out);
}

.pane-resizer:hover::after,
.pane-resizer:focus-visible::after,
.pane-resizer.is-dragging::after {
  background: var(--accent);
}

.pane-resizer:focus-visible {
  outline: none;
}

/* Only the desktop layout, where the sidebar and the list sit side by side, can be resized. */
@media (width >= 1180px) {
  .pane-resizer {
    display: block;
  }
}
</style>
