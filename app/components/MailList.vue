<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { startMailDrag } from '~/utils/mail-drag'
import { mailQueueState } from '../../shared/mail-queue'
import type { MailQueueItem } from '../../shared/mail-queue'
import { fileAttachments, type MailSummary } from '../../shared/mail'
import {
  mailParty,
  mailPreview,
  mailListDate,
  mailHeaderDate,
  previewKeywords,
} from '~/utils/mail-presentation'
import { useNativeMailSwipe, type SwipeMailAction } from '~/composables/useNativeMailSwipe'
import { useMailListSelection } from '~/composables/useMailListSelection'
import { useMailRowSwipe } from '~/composables/useMailRowSwipe'
import MailRowActions from './MailRowActions.vue'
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
    /** Sent mail names its recipients instead of the sender. */
    sent?: boolean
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
const swipeEnabled = ref(false)
const coarse = ref(false)
onMounted(() => {
  swipeEnabled.value = !!props.nativeSwipe && swipe.supported
  coarse.value = window.matchMedia?.('(pointer: coarse)').matches ?? false
})
const list = ref<HTMLUListElement>()
const dragging = ref<number[]>([])
const selection = useMailListSelection({
  rows: () => props.rows,
  selected: () => props.selected,
  selectable: () => props.selectable,
  select: ids => emit('select', ids),
  read: id => emit('read', id),
  list,
})
const { targets, checkboxClick, selectAll, navigate } = selection

const rowSwipe = useMailRowSwipe({
  act: (action, id) => emit('swipe', action, id),
  longPress: id => props.selectable && toggleSelected(id),
})
/** Adds the row to the selection, or removes it when it is already selected. */
function toggleSelected(id: number) {
  const ids = props.selected.map(Number)
  emit('select', ids.includes(id) ? ids.filter(other => other !== id) : [...ids, id])
}
function rowMenu(event: MouseEvent, row: { id: number | string }) {
  if (rowSwipe.suppressMenu(event)) return
  if (props.selectable) emit('context', targets(row))
}
function rowPointer(event: PointerEvent, id: number) {
  if (event.type === 'pointerdown') rowSwipe.begin(event, id)
  else if (event.type === 'pointermove') rowSwipe.move(event)
  else if (event.type === 'pointerup') rowSwipe.finish(event)
  else rowSwipe.cancel()
}

function rowClick(event: MouseEvent, row: { id: number | string }, index: number) {
  if (rowSwipe.suppressClick(event, Number(row.id))) return
  // With a selection on a touch screen, a tap adds or removes the row instead of opening it.
  if (props.selectable && props.selected.length && coarse.value) {
    toggleSelected(Number(row.id))
    return
  }
  if (swipeEnabled.value && swipe.suppressClick(event, Number(row.id))) return
  selection.rowClick(event, row, index)
}
function dragStart(event: DragEvent, row: { id: number | string }) {
  dragging.value = targets(row)
  startMailDrag(event, dragging.value)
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
          'swipe-row': nativeSwipe,
          'is-dragging': rowSwipe.drag.value?.id === Number(row.id),
          'is-swiped': rowSwipe.offset(Number(row.id)) !== 0,
        },
      ]"
      :data-swipe-id="row.id"
      :style="{ '--swipe-x': `${rowSwipe.offset(Number(row.id))}px` }"
      :draggable="selectable"
      @dragstart="dragStart($event, row)"
      @dragend="dragging = []"
      @contextmenu="rowMenu($event, row)"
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
        @pointerdown="nativeSwipe && rowPointer($event, Number(row.id))"
        @pointermove="nativeSwipe && rowPointer($event, Number(row.id))"
        @pointerup="nativeSwipe && rowPointer($event, Number(row.id))"
        @pointercancel="nativeSwipe && rowPointer($event, Number(row.id))"
      >
        <span class="message-list-heading"
          ><strong :title="mailParty(row, sent)">{{ mailParty(row, sent) }}</strong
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
      <MailRowActions v-if="rowSwipe.offset(Number(row.id)) !== 0" :action="rowSwipe.drag.value?.action" />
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
