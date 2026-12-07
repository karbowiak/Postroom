<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import InboxBundleRow from './InboxBundleRow.vue'
import InboxMessageRow from './InboxMessageRow.vue'
import MailRowActions from './MailRowActions.vue'
import { useMailRowSwipe } from '~/composables/useMailRowSwipe'
import type { GroupedMailMessage, GroupedMailPage } from '~/types/api'
import type { BundleExpansion } from '~/composables/useInboxBundles'
import { useMailListSelection } from '~/composables/useMailListSelection'
import { useNativeMailSwipe, type SwipeMailAction } from '~/composables/useNativeMailSwipe'
import { startMailDrag } from '~/utils/mail-drag'
import type { HighlightAction } from '~/utils/mail-highlight'
import type { PreviewFile } from './AttachmentPreview.vue'
import {
  bundleKey,
  inboxDayDate,
  inboxDayLabel,
  visibleCardMessages,
  type InboxBundle,
  type InboxDay,
} from '~/utils/inbox-cards'

/**
 * The card inbox: day groups with bundles and single messages. Selection, keyboard and context
 * menus work on the visible messages, so a collapsed bundle never hides selected mail.
 */
const props = withDefaults(
  defineProps<{
    page: GroupedMailPage
    expansions: ReadonlyMap<string, BundleExpansion>
    selected: number[]
    current?: number
    referenceTime: number
    /** Inbox contexts offer Mark all done and bundle Archive. */
    triage?: boolean
    accountLabels?: Record<number, string>
  }>(),
  { current: undefined, triage: false, accountLabels: undefined },
)
const emit = defineEmits<{
  read: [id: number]
  select: [ids: number[]]
  context: [ids: number[]]
  swipe: [action: SwipeMailAction, id: number]
  toggle: [day: string, tagId: number]
  more: [day: string, tagId: number]
  markDay: [day: InboxDay]
  archiveBundle: [day: InboxDay, bundle: InboxBundle]
  viewTag: [tagId: number]
}>()
const list = ref<HTMLElement>()
const dragging = ref<number[]>([])
const members = (day: string, tagId: number) => props.expansions.get(bundleKey(day, tagId))?.messages
const messages = computed(() => visibleCardMessages(props.page, members))
const positions = computed(() => new Map(messages.value.map((message, index) => [message.id, index])))
const selection = useMailListSelection({
  rows: () => messages.value,
  selected: () => props.selected,
  selectable: () => true,
  select: ids => emit('select', ids),
  read: id => emit('read', Number(id)),
  list,
})
const swipeEnabled = ref(false)

const rowSwipe = useMailRowSwipe({
  act: (action, id) => emit('swipe', action, id),
  longPress: id => toggleSelected(id),
})
/** Bindings that make one message row swipeable and long-pressable on a touch screen. */
function swipeRow(id: number) {
  const x = rowSwipe.offset(id)
  return {
    'data-swipe-id': id,
    class: ['swipe-row', { 'is-dragging': rowSwipe.drag.value?.id === id, 'is-swiped': x !== 0 }],
    style: { '--swipe-x': `${x}px` },
  }
}
function rowMenu(event: MouseEvent, message: GroupedMailMessage) {
  if (rowSwipe.suppressMenu(event)) return
  emit('context', selection.targets(message))
}

const position = (message: GroupedMailMessage) => positions.value.get(message.id) ?? 0
/** With a selection on a touch screen, a tap adds or removes the row instead of opening it. */
function toggleSelected(id: number) {
  emit(
    'select',
    props.selected.includes(id) ? props.selected.filter(other => other !== id) : [...props.selected, id],
  )
}
function open(event: MouseEvent, message: GroupedMailMessage) {
  if (rowSwipe.suppressClick(event, message.id)) return
  if (swipeEnabled.value && props.selected.length) return toggleSelected(message.id)
  selection.rowClick(event, message, position(message))
}
// A bundle swipe only opens the same Archive review as its menu; no gesture moves a group by itself.
const swipedBundle = shallowRef<{ day: InboxDay; bundle: InboxBundle }>()
const bundleSwipe = useNativeMailSwipe(
  () => swipedBundle.value && emit('archiveBundle', swipedBundle.value.day, swipedBundle.value.bundle),
  {
    leftOnly: true,
  },
)
const bundleHint = bundleSwipe.hint
onMounted(() => {
  swipeEnabled.value = window.matchMedia?.('(pointer: coarse)').matches ?? false
})
function bundlePointer(event: PointerEvent, day: InboxDay, bundle: InboxBundle) {
  if (!swipeEnabled.value || !props.triage) return
  if (event.type === 'pointerdown') {
    swipedBundle.value = { day, bundle }
    bundleSwipe.begin(event, bundle.tag.id)
  } else if (event.type === 'pointermove') {
    bundleSwipe.move(event)
  } else if (event.type === 'pointerup') {
    bundleSwipe.finish(event)
  } else {
    bundleSwipe.cancel()
  }
}
function bundleClick(event: MouseEvent, bundle: InboxBundle) {
  if (swipeEnabled.value && bundleSwipe.suppressClick(event, bundle.tag.id)) event.stopPropagation()
}
function pointer(event: PointerEvent, message: GroupedMailMessage) {
  if (event.type === 'pointerdown') rowSwipe.begin(event, message.id)
  else if (event.type === 'pointermove') rowSwipe.move(event)
  else if (event.type === 'pointerup') rowSwipe.finish(event)
  else rowSwipe.cancel()
}
function dragStart(event: DragEvent, message: GroupedMailMessage) {
  dragging.value = selection.targets(message)
  startMailDrag(event, dragging.value)
}
// A highlight's action opens the event editor or the attachment preview over the list.
const eventFields = shallowRef<Extract<HighlightAction, { kind: 'calendar' }>['fields']>()
const eventOpen = ref(false)
const previewFile = shallowRef<PreviewFile | null>(null)
const previewOpen = ref(false)
function highlightAction(messageId: number, action: HighlightAction) {
  if (action.kind === 'calendar') {
    eventFields.value = action.fields
    eventOpen.value = true
  } else {
    previewFile.value = { ...action.file, messageId }
    previewOpen.value = true
  }
}
const headingId = (day: InboxDay, index: number) => `inbox-day-${day.day}-${index}`
function dayCount(day: InboxDay) {
  const total = `${day.total.toLocaleString('en-GB')} ${day.total === 1 ? 'message' : 'messages'}`
  return day.unread ? `${total}, ${day.unread.toLocaleString('en-GB')} unread` : total
}
</script>

<template>
  <div
    ref="list"
    :class="['inbox-cards', 'pane-scroll', { 'has-selection': selected.length > 0 }]"
    @keydown="selection.selectAll"
  >
    <section
      v-for="(day, dayIndex) in page.days"
      :key="`${day.day}-${dayIndex}`"
      class="inbox-day"
      :aria-labelledby="headingId(day, dayIndex)"
    >
      <header class="inbox-day-header">
        <h2 :id="headingId(day, dayIndex)">
          <time :datetime="day.day" :title="inboxDayDate(day.day)">{{
            inboxDayLabel(day.day, referenceTime)
          }}</time><span v-if="day.continued" class="inbox-day-continued">continued</span>
        </h2>
        <span class="inbox-day-count">{{ dayCount(day) }}</span>
        <UButton
          v-if="triage && day.total > 1"
          variant="link"
          size="sm"
          icon="i-lucide-check-check"
          class="inbox-day-done"
          :aria-label="`Mark all done for ${inboxDayLabel(day.day, referenceTime)}: review Archive`"
          @click="emit('markDay', day)"
          ><span class="inbox-day-done-label">Mark all done</span></UButton
        >
      </header>
      <ul class="inbox-day-rows" aria-label="Messages">
        <li
          v-for="row in day.rows"
          :key="row.kind === 'bundle' ? `b${row.tag.id}` : `m${row.message.id}`"
          class="inbox-day-row"
        >
          <InboxBundleRow
            v-if="row.kind === 'bundle'"
            :bundle="row"
            :day="day.day"
            :expansion="expansions.get(bundleKey(day.day, row.tag.id))"
            :triage="triage"
            :swipeable="swipeEnabled && triage"
            :reference-time="referenceTime"
            @click.capture="bundleClick($event, row)"
            @pointer="bundlePointer($event, day, row)"
            @toggle="emit('toggle', day.day, row.tag.id)"
            @more="emit('more', day.day, row.tag.id)"
            @archive="emit('archiveBundle', day, row)"
            @view-all="emit('viewTag', row.tag.id)"
            @highlight="highlightAction"
          >
            <template #hint>
              <span
                v-if="bundleHint?.id === row.tag.id && swipedBundle?.bundle === row"
                :class="['native-swipe-hint', { 'is-armed': bundleHint.armed }]"
                aria-hidden="true"
              >
                <UIcon name="i-lucide-archive" />Archive {{ row.total.toLocaleString('en-GB') }}…
              </span>
            </template>
            <InboxMessageRow
              v-for="message in members(day.day, row.tag.id)"
              :key="message.id"
              member
              :bundle-tag-id="row.tag.id"
              :message="message"
              :selected="selected.includes(message.id)"
              :current="current === message.id"
              :selectable="true"
              :dragging="dragging.includes(message.id)"
              :account-label="accountLabels?.[message.mailAccountId]"
              :reference-time="referenceTime"
              draggable="true"
              v-bind="swipeRow(message.id)"
              @dragstart="dragStart($event, message)"
              @dragend="dragging = []"
              @contextmenu="rowMenu($event, message)"
              @open="open($event, message)"
              @check="selection.checkboxClick($event, message, position(message))"
              @navigate="selection.navigate($event, position(message))"
              @pointer="pointer($event, message)"
              @highlight="highlightAction(message.id, $event)"
            >
              <MailRowActions
                v-if="rowSwipe.offset(message.id) !== 0"
                :action="rowSwipe.drag.value?.action"
              />
            </InboxMessageRow>
          </InboxBundleRow>
          <InboxMessageRow
            v-else
            :message="row.message"
            :selected="selected.includes(row.message.id)"
            :current="current === row.message.id"
            :selectable="true"
            :dragging="dragging.includes(row.message.id)"
            :account-label="accountLabels?.[row.message.mailAccountId]"
            :reference-time="referenceTime"
            draggable="true"
            v-bind="swipeRow(row.message.id)"
            @dragstart="dragStart($event, row.message)"
            @dragend="dragging = []"
            @contextmenu="rowMenu($event, row.message)"
            @open="open($event, row.message)"
            @check="selection.checkboxClick($event, row.message, position(row.message))"
            @navigate="selection.navigate($event, position(row.message))"
            @pointer="pointer($event, row.message)"
            @highlight="highlightAction(row.message.id, $event)"
          >
            <MailRowActions
              v-if="rowSwipe.offset(row.message.id) !== 0"
              :action="rowSwipe.drag.value?.action"
            />
          </InboxMessageRow>
        </li>
      </ul>
    </section>
    <LazyCalendarEventDialog
      v-if="eventFields"
      v-model:open="eventOpen"
      :event="null"
      :day="eventFields.start.slice(0, 10)"
      :prefill="eventFields"
    />
    <LazyAttachmentPreview v-if="previewFile" v-model:open="previewOpen" :file="previewFile" />
  </div>
</template>

<style scoped>
@layer postroom {
  /* The list sits a step below the pane, so each mail and bundle rises from it as its own card. */
  .inbox-cards {
    padding: 0 0 10px;
    scrollbar-gutter: stable both-edges;
    scroll-padding-block: 44px 6px;
    background: var(--ui-bg);
  }

  .inbox-day + .inbox-day {
    margin-top: 10px;
  }

  /* The day header stays visible while its rows scroll beneath it. */
  .inbox-day-header {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    gap: 8px;
    align-items: center;
    min-height: 40px;
    padding: 6px 8px 4px;
    background: var(--ui-bg);
  }

  .inbox-day-header h2 {
    display: flex;
    gap: 6px;
    align-items: baseline;
    min-width: 0;
    font-size: var(--text-meta);
    font-weight: 650;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .inbox-day-continued {
    font-size: var(--text-meta);
    font-weight: 500;
    color: var(--muted);
  }

  .inbox-day-count {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: var(--text-meta);
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    white-space: nowrap;
  }

  .inbox-day-done {
    flex-shrink: 0;
    min-height: 32px;
  }

  .inbox-day-rows {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
    padding: 0;
    margin: 0;
    list-style: none;
  }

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

  /* In a narrow list the day separator stays one quiet line: the action keeps only its icon. */
  @container (width < 480px) {
    .inbox-day-header {
      min-height: 32px;
      padding-block: 2px;
    }

    .inbox-day-done-label {
      display: none;
    }
  }

  @container (width < 360px) {
    .inbox-day-count {
      display: none;
    }

    .inbox-day-header h2 {
      flex: 1;
    }
  }
}

/* Outside the layer: these must beat the shared row rules in the unlayered mail.css. */
.inbox-day-row {
  overflow: clip;
  background: var(--row-card);
  border-radius: var(--radius-card);
  box-shadow: var(--row-card-shadow);
}

.inbox-day-row > .inbox-message {
  padding: 12px;
  border-radius: var(--radius-card);
}

/* The avatar carries the unread dot, and the checkbox takes its place on hover or in select mode,
   so a card has the same gutter on both sides. */
.inbox-day-row > :deep(.inbox-message > .message-select) {
  position: absolute;
  top: 14px;
  left: 12px;
  z-index: 1;
  width: 32px;
  height: 32px;
  min-height: 0;
}

.inbox-day-row > :deep(.inbox-message > .message-select .unread-dot) {
  top: -2px;
  left: -2px;
  box-shadow: 0 0 0 2px var(--row-card);
}

.inbox-day-row > :deep(.inbox-message > .message-select .message-checkbox) {
  top: 50%;
  left: 50%;
  translate: -50% -50%;
}

.inbox-day-row > :deep(.inbox-message > .inbox-message-avatar) {
  transition: opacity var(--duration-fast) var(--ease-out);
}

.has-selection .inbox-day-row > :deep(.inbox-message > .inbox-message-avatar) {
  opacity: 0;
}

@media (hover: hover) {
  .inbox-day-row > :deep(.inbox-message:is(:hover, :focus-within) > .inbox-message-avatar) {
    opacity: 0;
  }
}

/* Touch screens show the checkbox only in select mode, over the avatar. */
@media (hover: none) {
  .inbox-cards:not(.has-selection) .inbox-day-row > :deep(.inbox-message .message-checkbox) {
    opacity: 0;
  }
}

/* A card needs no divider below it. */
.inbox-day-row > .inbox-message::after {
  display: none;
}

.inbox-day-row > .inbox-message:not(.active, :hover) {
  background: var(--row-card);
}
</style>
