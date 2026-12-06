<script setup lang="ts">
import { ref, nextTick, onMounted } from 'vue'
import { startMailDrag } from '~/utils/mail-drag'
import { mailQueueState } from '../../shared/mail-queue'
import type { MailQueueItem } from '../../shared/mail-queue'
import { fileAttachments, type MailSummary } from '../../shared/mail'
import {
  mailSender,
  mailPreview,
  mailListDate,
  mailHeaderDate,
  previewKeywords,
} from '~/utils/mail-presentation'
import { useNativeMailSwipe, type SwipeMailAction } from '~/composables/useNativeMailSwipe'
const props = withDefaults(
  defineProps<{
    rows: (MailSummary | MailQueueItem)[]
    selected: (number | string)[]
    current?: number | string
    referenceTime: number
    selectable?: boolean
    nativeSwipe?: boolean
    /** Names of the mail accounts, when a unified list mixes several. */
    accountLabels?: Record<number, string>
  }>(),
  { current: undefined, selectable: true, accountLabels: undefined },
)
const emit = defineEmits<{
  read: [id: number | string]
  /** The whole new selection, for range and modifier clicks. */
  select: [ids: number[]]
  /** Messages a right-click applies to: the selection if the row is in it, else just that row. */
  context: [ids: number[]]
  swipe: [action: SwipeMailAction, id: number]
}>()
const swipe = useNativeMailSwipe((action, id) => emit('swipe', action, id))
const { hint, swipeActions } = swipe
const swipeEnabled = ref(false)
onMounted(() => {
  swipeEnabled.value = !!props.nativeSwipe && swipe.supported
})
const list = ref<HTMLUListElement>()
/** Where Shift+click ranges start: the last row clicked with a modifier or checkbox. */
const anchor = ref<number | null>(null)
const dragging = ref<number[]>([])

function targets(row: { id: number | string }) {
  const id = Number(row.id)
  return props.selected.includes(id) ? (props.selected as number[]) : [id]
}
function rangeTo(index: number) {
  const start = anchor.value ?? index
  const [from, to] = start < index ? [start, index] : [index, start]
  const range = props.rows.slice(from, to + 1).map(row => Number(row.id))
  return [...new Set([...(props.selected as number[]), ...range])]
}
function toggled(id: number) {
  const current = props.selected as number[]
  return current.includes(id) ? current.filter(item => item !== id) : [...current, id]
}
/** Plain click opens; Cmd/Ctrl+click toggles; Shift+click selects a range from the anchor. */
function rowClick(event: MouseEvent, row: { id: number | string }, index: number) {
  if (swipeEnabled.value && swipe.suppressClick(event, Number(row.id))) return
  if (props.selectable && (event.metaKey || event.ctrlKey)) {
    emit('select', toggled(Number(row.id)))
    anchor.value = index
  } else if (props.selectable && event.shiftKey) {
    emit('select', rangeTo(index))
  } else {
    emit('read', row.id)
  }
}
function checkboxClick(event: MouseEvent, row: { id: number | string }, index: number) {
  emit('select', event.shiftKey ? rangeTo(index) : toggled(Number(row.id)))
  if (!event.shiftKey) anchor.value = index
}
function dragStart(event: DragEvent, row: { id: number | string }) {
  dragging.value = targets(row)
  startMailDrag(event, dragging.value)
}
function selectAll(event: KeyboardEvent) {
  if (!props.selectable || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'a') return
  event.preventDefault()
  emit(
    'select',
    props.rows.map(row => Number(row.id)),
  )
}
async function navigate(event: KeyboardEvent, index: number) {
  if (
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
  ) {
    return
  }
  const next =
    event.key === 'ArrowDown'
      ? index + 1
      : event.key === 'ArrowUp'
        ? index - 1
        : event.key === 'Home'
          ? 0
          : props.rows.length - 1
  event.preventDefault()
  const row = props.rows[Math.max(0, Math.min(next, props.rows.length - 1))]
  if (!row) return
  emit('read', row.id)
  await nextTick()
  const button = list.value?.querySelector<HTMLButtonElement>(`[data-message-id="${row.id}"]`)
  button?.focus({ preventScroll: true })
  button?.scrollIntoView?.({ block: 'nearest' })
}
</script>
<template>
  <ul
    ref="list"
    :class="['message-list', 'pane-scroll', { 'has-selection': selected.length > 0 }]"
    aria-label="Messages"
    @keydown="selectAll"
  >
    <li
      v-for="(row, index) in rows"
      :key="row.id"
      :class="[
        'message-list-row',
        'list-row',
        {
          active: current === row.id || selected.includes(row.id),
          unread: !row.flags.includes('\\Seen'),
          dragging: dragging.includes(Number(row.id)),
          'native-swipe-row': swipeEnabled,
        },
      ]"
      :draggable="selectable"
      @dragstart="dragStart($event, row)"
      @dragend="dragging = []"
      @contextmenu="selectable && emit('context', targets(row))"
    >
      <div
        class="message-select"
        @click.capture.stop.prevent="selectable && checkboxClick($event, row, index)"
      >
        <UCheckbox
          v-if="selectable"
          class="message-checkbox"
          :model-value="selected.includes(row.id)"
          :aria-label="`Select ${row.subject}`"
        /><span v-if="!row.flags.includes('\\Seen')" class="unread-dot" title="Unread" />
      </div>
      <button
        class="message-list-button"
        :data-message-id="row.id"
        :aria-current="current === row.id ? 'true' : undefined"
        @click="rowClick($event, row, index)"
        @keydown="navigate($event, index)"
        @pointerdown="swipeEnabled && swipe.begin($event, Number(row.id))"
        @pointermove="swipeEnabled && swipe.move($event)"
        @pointerup="swipeEnabled && swipe.finish($event)"
        @pointercancel="swipeEnabled && swipe.cancel()"
      >
        <span class="message-list-heading"
          ><strong :title="mailSender(row.sender).name">{{ mailSender(row.sender).name }}</strong
          ><span class="message-list-meta">
            <span
              v-if="'state' in row && !['draft', 'server'].includes(row.state)"
              :class="[
                'mail-tag',
                row.state === 'uncertain'
                  ? 'tag-rose'
                  : row.state === 'sent-unfiled'
                    ? 'tag-sky'
                    : 'tag-amber',
              ]"
              >{{ mailQueueState(row.state) }}</span
            >
            <span v-if="row.tags.length" class="message-list-tags" aria-label="Mail tags">
              <!-- One line of at most two tags keeps every row the same height; the rest fold into +N. -->
              <span
                v-for="tag in row.tags.slice(0, 2)"
                :key="tag.id"
                :class="[
                  'mail-tag',
                  'message-list-tag',
                  `tag-${tag.color}`,
                  { 'is-suggested': tag.state === 'suggested' },
                ]"
                :title="`${tag.state === 'suggested' ? 'Suggested tag' : 'Tag'}: ${tag.name}`"
                ><UIcon v-if="tag.state === 'suggested'" name="i-lucide-sparkles" /><span>{{
                  tag.name
                }}</span></span
              ><span
                v-if="row.tags.length > 2"
                class="mail-tag message-list-tag tag-neutral"
                :title="
                  row.tags
                    .slice(2)
                    .map((tag: { name: string }) => tag.name)
                    .join(', ')
                "
                >+{{ row.tags.length - 2 }}</span
              >
            </span>
            <span class="message-list-received"
              ><span class="received-summary"
                ><UIcon
                  v-if="row.flags.includes('\\Flagged')"
                  name="i-lucide-flag"
                  class="message-flag"
                  title="Flagged"
                /><UIcon
                  v-if="fileAttachments(row.attachments).length"
                  name="i-lucide-paperclip"
                  title="Has attachments"
                /><time
                  :datetime="row.date"
                  :title="mailHeaderDate(row.date)"
                  :aria-label="mailHeaderDate(row.date)"
                  ><span class="received-label">{{ mailListDate(row.date, referenceTime) }}</span></time
                ></span
              ></span
            >
          </span></span
        >
        <span class="message-list-subject">{{ row.subject || '(No subject)' }}</span>
        <span class="message-list-preview"
          ><span
            v-if="row.mailAccountId != null && accountLabels?.[row.mailAccountId]"
            class="preview-account"
            >{{ accountLabels[row.mailAccountId] }} · </span
          ><span
            v-if="previewKeywords(row.serverKeywords).length"
            class="preview-keyword"
            :title="`Server keywords: ${previewKeywords(row.serverKeywords).join(', ')}`"
            >{{ previewKeywords(row.serverKeywords)[0] }} · </span
          >{{ mailPreview(row.snippet) || 'No preview available' }}</span
        >
      </button>
      <span
        v-if="hint?.id === row.id"
        :class="['native-swipe-hint', { 'is-armed': hint.armed, 'is-right': hint.right }]"
        aria-hidden="true"
      >
        <UIcon :name="swipeActions[hint.action].icon" />{{ swipeActions[hint.action].label }}
      </span>
    </li>
  </ul>
</template>

<style scoped>
@layer postroom {
  .native-swipe-row {
    position: relative;
    touch-action: pan-y pinch-zoom;
  }

  .native-swipe-hint {
    position: absolute;
    inset-block: 0;
    inset-inline-end: 0;
    display: flex;
    gap: 0.5rem;
    align-items: center;
    padding-inline: 1rem;
    color: var(--ui-text);
    pointer-events: none;
    background: var(--ui-bg-elevated);
  }

  .native-swipe-hint.is-right {
    inset-inline: 0 auto;
  }

  .native-swipe-hint.is-armed {
    color: var(--ui-text-highlighted);
    background: var(--active);
  }
}
</style>
