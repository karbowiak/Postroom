<script setup lang="ts">
import PersonAvatar from './PersonAvatar.vue'
import MailTagSheet, { type TagSheetAction } from './MailTagSheet.vue'
import { computed, ref, watch } from 'vue'
import { mailSender, mailHeaderDate, previewKeywords } from '~/utils/mail-presentation'
import { useAccountQuery } from '~/composables/useAccountQuery'
import type { MailSummary } from '../../shared/mail'
import { hasOpenPgpSignature } from '../../shared/mail-openpgp'
const props = defineProps<{
  message: Pick<
    MailSummary,
    'sender' | 'subject' | 'recipients' | 'date' | 'folder' | 'tags' | 'serverKeywords'
  > & { id: number | string; attachments?: { contentType: string }[] }
  /** The tags a person can add; with it, a phone edits tags in a bottom sheet. */
  available?: { id: number; name: string; color: string }[]
}>()
const emit = defineEmits<{ review: [id: number, action: TagSheetAction] }>()
const expanded = ref(false)
const sheetOpen = ref(false)
const sender = computed(() => mailSender(props.message.sender))
// A sender who is in the address book links to their contact card.
const senderContact = useAccountQuery(
  () => ['contact-by-email', sender.value.email.toLowerCase()],
  request =>
    request<{ contact: { id: number; name: string } | null }>('/api/contacts/lookup', {
      query: { email: sender.value.email },
    }),
  { enabled: () => sender.value.email.includes('@'), staleTime: 5 * 60_000 },
)
const contact = computed(() => senderContact.data.value?.contact ?? null)
const tags = computed(() => props.message.tags || [])
const acceptedTags = computed(() => tags.value.filter(tag => tag.state === 'accepted'))
const suggestedTags = computed(() => tags.value.filter(tag => tag.state === 'suggested'))
// System keywords such as $hasnoattachment come from servers and clients; people did not set them.
const keywords = computed(() => previewKeywords(props.message.serverKeywords || []))
const sheetLabel = computed(() => {
  const names = [
    ...acceptedTags.value.map(tag => tag.name),
    ...suggestedTags.value.map(tag => `${tag.name} (suggested)`),
  ]
  return names.length ? `Tags: ${names.join(', ')}. Edit tags` : 'Add a tag'
})
watch(
  () => props.message.id,
  () => {
    expanded.value = false
    sheetOpen.value = false
  },
)
</script>
<template>
  <header class="reader-message-header">
    <div class="reader-header-summary">
      <PersonAvatar :name="sender.name" :hue-key="sender.email || sender.name" size="lg" aria-hidden="true" />
      <div class="reader-message-info">
        <div class="reader-sender-line">
          <strong :title="sender.email">{{ sender.name }}</strong><span
            v-if="sender.email && sender.email !== sender.name"
            class="reader-sender-email"
            >{{ sender.email }}</span
          ><NuxtLink
            v-if="contact"
            :to="`/contacts/${contact.id}`"
            class="reader-sender-contact"
            :title="`Open ${contact.name || sender.name} in Contacts`"
            :aria-label="`Open ${contact.name || sender.name} in Contacts`"
            ><UIcon name="i-lucide-contact-round"
          /></NuxtLink>
        </div>
        <h1>{{ message.subject || '(No subject)' }}</h1>
        <button
          class="reader-address-toggle"
          :aria-expanded="expanded"
          aria-label="Show message details"
          @click="expanded = !expanded"
        >
          <span>To: {{ message.recipients || 'Undisclosed recipients' }}</span
          ><UIcon :name="expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
        </button>
      </div>
      <div class="reader-header-aside">
        <div class="reader-header-topline">
          <!-- Phones show compact chips; a tap opens the tag sheet. -->
          <button
            v-if="available"
            type="button"
            class="reader-tags-button"
            :aria-label="sheetLabel"
            @click="sheetOpen = true"
          >
            <span v-for="tag in acceptedTags" :key="tag.id" :class="['mail-tag', `tag-${tag.color}`]">{{
              tag.name
            }}</span><span
              v-for="tag in suggestedTags"
              :key="tag.id"
              :class="['mail-tag', 'reader-suggestion', `tag-${tag.color}`]"
              ><UIcon name="i-lucide-sparkles" />{{ tag.name }}</span
            ><span v-if="!acceptedTags.length && !suggestedTags.length" class="mail-tag reader-tags-add"
              ><UIcon name="i-lucide-plus" />Tag</span
            >
          </button>
          <div
            v-if="acceptedTags.length || suggestedTags.length || keywords.length"
            class="reader-header-tags"
            aria-label="Message labels"
          >
            <span
              v-for="tag in acceptedTags"
              :key="tag.id"
              :class="['mail-tag', 'reader-tag', `tag-${tag.color}`]"
              :title="tag.name"
              ><span>{{ tag.name }}</span
              ><button
                type="button"
                class="reader-tag-remove"
                :aria-label="`Remove ${tag.name}`"
                @click="emit('review', tag.id, 'remove')"
              >
                <UIcon name="i-lucide-x" /></button
            ></span>
            <span
              v-for="tag in suggestedTags"
              :key="tag.id"
              :class="['mail-tag', 'reader-tag', 'reader-suggestion', `tag-${tag.color}`]"
              :title="`Suggested · model score ${Math.round((tag.score ?? 0) * 100)}%${tag.reason ? `\n${tag.reason}` : ''}`"
              ><UIcon name="i-lucide-sparkles" class="reader-suggestion-icon" /><span>{{ tag.name }}</span
              ><span class="reader-suggestion-score">{{ Math.round((tag.score ?? 0) * 100) }}%</span
              ><button
                type="button"
                class="reader-tag-remove"
                :aria-label="`Accept suggested tag ${tag.name}`"
                @click="emit('review', tag.id, 'accept')"
              >
                <UIcon name="i-lucide-check" /></button
              ><button
                type="button"
                class="reader-tag-remove"
                :aria-label="`Dismiss suggested tag ${tag.name}`"
                @click="emit('review', tag.id, 'reject')"
              >
                <UIcon name="i-lucide-x" /></button
            ></span>
            <span v-for="keyword in keywords" :key="keyword" class="server-keyword" title="Server keyword">{{
              keyword
            }}</span>
          </div>
          <time :datetime="message.date">{{ mailHeaderDate(message.date) }}</time>
        </div>
        <div :id="`mail-privacy-${message.id}`" class="reader-privacy-slot" />
      </div>
    </div>
    <MailOpenPgpStatus
      v-if="typeof message.id === 'number' && hasOpenPgpSignature(message.attachments || [])"
      :key="message.id"
      :message-id="message.id"
      signature
    />
    <dl v-if="expanded" class="reader-address-details">
      <dt>From</dt>
      <dd>{{ message.sender }}</dd>
      <dt>To</dt>
      <dd>{{ message.recipients || 'Undisclosed recipients' }}</dd>
      <dt>Date</dt>
      <dd>{{ mailHeaderDate(message.date) }}</dd>
      <dt>Folder</dt>
      <dd>{{ message.folder }}</dd>
    </dl>
    <MailTagSheet
      v-if="available"
      v-model:open="sheetOpen"
      :tags="tags"
      :available="available"
      @review="(id, action) => emit('review', id, action)"
    />
  </header>
</template>
