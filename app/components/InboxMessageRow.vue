<script setup lang="ts">
import { computed } from 'vue'
import MailHighlight from './MailHighlight.vue'
import PersonAvatar from './PersonAvatar.vue'
import type { GroupedMailMessage } from '~/types/api'
import { mailHeaderDate, mailPreview, mailSender } from '~/utils/mail-presentation'
import { cardTime } from '~/utils/inbox-cards'
import { messageHighlight, type HighlightAction } from '~/utils/mail-highlight'

/** One message in the card inbox: the Classic row's text with an avatar. Events go to the list. */
const props = defineProps<{
  message: GroupedMailMessage
  selected: boolean
  current: boolean
  selectable: boolean
  dragging?: boolean
  /** Inside an expanded bundle: no avatar, a smaller indent. */
  member?: boolean
  accountLabel?: string
  /** The bundle a member sits in; its own tag is not repeated on the row. */
  bundleTagId?: number
  /** Dates in a highlight count days from this time. */
  referenceTime?: number
}>()
const emit = defineEmits<{
  open: [event: MouseEvent]
  check: [event: MouseEvent]
  navigate: [event: KeyboardEvent]
  pointer: [event: PointerEvent]
  highlight: [action: HighlightAction]
}>()
const sender = computed(() => mailSender(props.message.sender))
const tags = computed(() => props.message.tags.filter(tag => tag.id !== props.bundleTagId))
const hiddenTags = computed(() => props.message.tagCount - props.message.tags.length)
const highlight = computed(() => messageHighlight(props.message))
</script>

<template>
  <div
    :class="[
      'inbox-message',
      'message-list-row',
      'list-row',
      { active: current || selected, unread: message.unread, dragging, 'is-member': member },
    ]"
  >
    <div class="message-select" @click.capture.stop.prevent="selectable && emit('check', $event)">
      <UCheckbox
        v-if="selectable"
        class="message-checkbox"
        :model-value="selected"
        :aria-label="`Select ${message.subject || '(No subject)'}`"
      /><span v-if="message.unread" class="unread-dot" title="Unread" />
    </div>
    <PersonAvatar
      v-if="!member"
      class="inbox-message-avatar"
      :name="sender.name"
      :hue-key="sender.email || sender.name"
      aria-hidden="true"
    />
    <div class="inbox-message-body">
      <button
        type="button"
        class="message-list-button"
        :data-message-id="message.id"
        :aria-current="current ? 'true' : undefined"
        @click="emit('open', $event)"
        @keydown="emit('navigate', $event)"
        @pointerdown="emit('pointer', $event)"
        @pointermove="emit('pointer', $event)"
        @pointerup="emit('pointer', $event)"
        @pointercancel="emit('pointer', $event)"
      >
        <span class="message-list-heading"
          ><strong :title="sender.name">{{ sender.name }}</strong
          ><span class="message-list-meta">
            <span v-if="tags.length || hiddenTags > 0" class="message-list-tags" aria-label="Mail tags">
              <span
                v-for="tag in tags"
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
                v-if="hiddenTags > 0"
                class="mail-tag message-list-tag tag-neutral"
                :title="`${hiddenTags} more tags`"
                >+{{ hiddenTags }}</span
              >
            </span>
            <span class="message-list-received"
              ><span class="received-summary"
                ><UIcon
                  v-if="message.starred"
                  name="i-lucide-flag"
                  class="message-flag"
                  title="Flagged"
                /><UIcon
                  v-if="message.hasAttachments"
                  name="i-lucide-paperclip"
                  title="Has attachments"
                /><time
                  :datetime="message.date"
                  :title="mailHeaderDate(message.date)"
                  :aria-label="mailHeaderDate(message.date)"
                  ><span class="received-label">{{ cardTime(message.date) }}</span></time
                ></span
              ></span
            >
          </span></span
        >
        <span class="message-list-subject">{{ message.subject || '(No subject)' }}</span>
        <span class="inbox-message-preview"
          ><span v-if="accountLabel" class="preview-account">{{ accountLabel }} · </span
          >{{ mailPreview(message.snippet) || 'No preview available' }}</span
        >
      </button>
      <MailHighlight
        v-if="highlight"
        :highlight="highlight"
        :message-id="message.id"
        :reference-time="referenceTime ?? Date.now()"
        @open="emit('open', $event)"
        @action="emit('highlight', $event)"
        @pointerdown="emit('pointer', $event)"
        @pointermove="emit('pointer', $event)"
        @pointerup="emit('pointer', $event)"
        @pointercancel="emit('pointer', $event)"
      />
    </div>
    <slot />
  </div>
</template>

<style scoped>
@layer postroom {
  .inbox-message {
    align-items: flex-start;
  }

  .inbox-message-avatar {
    width: 32px;
    height: 32px;
    margin-top: 2px;
    font-size: var(--text-label);
  }

  /* One preview line: a card row is no taller than its Classic row, with the avatar beside it. */
  .inbox-message-preview {
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: var(--text-meta);
    line-height: 18px;
    color: var(--muted);
    white-space: nowrap;
  }

  .inbox-message-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }

  .inbox-message.is-member {
    padding-inline-start: 6px;
  }
}
</style>
