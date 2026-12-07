<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import InboxBundleRow from './InboxBundleRow.vue'
import InboxMessageRow from './InboxMessageRow.vue'
import type { GroupedMailMessage, GroupedMailPage } from '~/types/api'
import type { BundleExpansion } from '~/composables/useInboxBundles'
import { useMailListSelection } from '~/composables/useMailListSelection'
import { useNativeMailSwipe, type SwipeMailAction } from '~/composables/useNativeMailSwipe'
import { startMailDrag } from '~/utils/mail-drag'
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
const swipe = useNativeMailSwipe((action, id) => emit('swipe', action, id))
const { hint, swipeActions } = swipe
const swipeEnabled = ref(false)
onMounted(() => {
  swipeEnabled.value = swipe.supported
})

const position = (message: GroupedMailMessage) => positions.value.get(message.id) ?? 0
function open(event: MouseEvent, message: GroupedMailMessage) {
  if (swipeEnabled.value && swipe.suppressClick(event, message.id)) return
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
  if (!swipeEnabled.value) return
  if (event.type === 'pointerdown') swipe.begin(event, message.id)
  else if (event.type === 'pointermove') swipe.move(event)
  else if (event.type === 'pointerup') swipe.finish(event)
  else swipe.cancel()
}
function dragStart(event: DragEvent, message: GroupedMailMessage) {
  dragging.value = selection.targets(message)
  startMailDrag(event, dragging.value)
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
            @click.capture="bundleClick($event, row)"
            @pointer="bundlePointer($event, day, row)"
            @toggle="emit('toggle', day.day, row.tag.id)"
            @more="emit('more', day.day, row.tag.id)"
            @archive="emit('archiveBundle', day, row)"
            @view-all="emit('viewTag', row.tag.id)"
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
              draggable="true"
              @dragstart="dragStart($event, message)"
              @dragend="dragging = []"
              @contextmenu="emit('context', selection.targets(message))"
              @open="open($event, message)"
              @check="selection.checkboxClick($event, message, position(message))"
              @navigate="selection.navigate($event, position(message))"
            />
          </InboxBundleRow>
          <InboxMessageRow
            v-else
            :message="row.message"
            :selected="selected.includes(row.message.id)"
            :current="current === row.message.id"
            :selectable="true"
            :dragging="dragging.includes(row.message.id)"
            :account-label="accountLabels?.[row.message.mailAccountId]"
            :class="{ 'native-swipe-row': swipeEnabled }"
            draggable="true"
            @dragstart="dragStart($event, row.message)"
            @dragend="dragging = []"
            @contextmenu="emit('context', selection.targets(row.message))"
            @open="open($event, row.message)"
            @check="selection.checkboxClick($event, row.message, position(row.message))"
            @navigate="selection.navigate($event, position(row.message))"
            @pointer="pointer($event, row.message)"
          >
            <span
              v-if="hint?.id === row.message.id"
              :class="['native-swipe-hint', { 'is-armed': hint.armed, 'is-right': hint.right }]"
              aria-hidden="true"
            >
              <UIcon :name="swipeActions[hint.action].icon" />{{ swipeActions[hint.action].label }}
            </span>
          </InboxMessageRow>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
@layer postroom {
  .inbox-cards {
    padding: 0 6px 6px;
    scrollbar-gutter: stable;
    scroll-padding-block: 44px 6px;
  }

  .inbox-day + .inbox-day {
    margin-top: 6px;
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
    background: var(--card-solid, var(--ui-bg));
  }

  .inbox-day-header h2 {
    display: flex;
    gap: 6px;
    align-items: baseline;
    min-width: 0;
    font-size: 12px;
    font-weight: 650;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .inbox-day-continued {
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
  }

  .inbox-day-count {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 12px;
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
</style>
