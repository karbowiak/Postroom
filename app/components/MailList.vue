<script setup lang="ts">
import { ref, nextTick } from 'vue'
import { mailQueueState } from '../../shared/mail-queue'
import {
  mailSender,
  mailPreview,
  mailListDate,
  mailListDateDetail,
  mailHeaderDate,
} from '~/utils/mail-presentation'
const props = withDefaults(
  defineProps<{
    rows: any[]
    selected: (number | string)[]
    current?: number | string
    referenceTime: number
    selectable?: boolean
  }>(),
  { selectable: true },
)
const emit = defineEmits<{ read: [id: number | string]; toggle: [id: number | string] }>()
const list = ref<HTMLUListElement>()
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
        },
      ]"
    >
      <div class="message-select">
        <UCheckbox
          v-if="selectable"
          class="message-checkbox"
          :model-value="selected.includes(row.id)"
          :aria-label="`Select ${row.subject}`"
          @update:model-value="emit('toggle', row.id)"
        /><span v-if="!row.flags.includes('\\Seen')" class="unread-dot" title="Unread" />
      </div>
      <button
        class="message-list-button"
        :data-message-id="row.id"
        :aria-current="current === row.id ? 'true' : undefined"
        @click="emit('read', row.id)"
        @keydown="navigate($event, index)"
      >
        <span class="message-list-heading"
          ><strong :title="mailSender(row.sender).name">{{ mailSender(row.sender).name }}</strong
          ><span class="message-list-meta">
            <span
              v-if="row.state && !['draft', 'server'].includes(row.state)"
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
            <span
              v-if="row.tags.length"
              :class="['message-list-tags', { 'tag-stack': row.tags.length > 2 }]"
              aria-label="Mail tags"
            >
              <span
                v-for="(tag, tagIndex) in row.tags"
                :key="tag.id"
                :class="[
                  'mail-tag',
                  'message-list-tag',
                  `tag-${tag.color}`,
                  { 'is-suggested': tag.state === 'suggested' },
                ]"
                :style="{ '--tag-order': Math.min(Number(tagIndex), 4) }"
                :title="`${tag.state === 'suggested' ? 'Suggested tag' : 'Tag'}: ${tag.name}`"
                ><UIcon v-if="tag.state === 'suggested'" name="i-lucide-sparkles" /><span>{{
                  tag.name
                }}</span></span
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
                  v-if="row.attachments.length"
                  name="i-lucide-paperclip"
                  title="Has attachments"
                /><time
                  :datetime="row.date"
                  :title="mailHeaderDate(row.date)"
                  :aria-label="mailHeaderDate(row.date)"
                  ><span class="received-label">{{ mailListDate(row.date, referenceTime) }}</span
                  ><span class="received-detail">{{
                    mailListDateDetail(row.date, referenceTime)
                  }}</span></time
                ></span
              ></span
            >
          </span></span
        >
        <span class="message-list-subject">{{ row.subject || '(No subject)' }}</span>
        <span class="message-list-preview"
          ><span
            v-if="row.serverKeywords.length"
            class="preview-keyword"
            :title="`Server keywords: ${row.serverKeywords.join(', ')}`"
            >{{ row.serverKeywords[0] }} · </span
          >{{ mailPreview(row.snippet) || 'No preview available' }}</span
        >
      </button>
    </li>
  </ul>
</template>
