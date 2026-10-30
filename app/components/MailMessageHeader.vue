<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { mailSender, mailHeaderDate } from '~/utils/mail-presentation'
const props = defineProps<{ message: any }>()
const emit = defineEmits<{ removeTag: [id: number] }>()
const expanded = ref(false)
const sender = computed(() => mailSender(props.message.sender))
const acceptedTags = computed(() => (props.message.tags || []).filter((tag: any) => tag.state === 'accepted'))
const initials = computed(() =>
  sender.value.name
    .split(/[\s@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0])
    .join('')
    .toUpperCase(),
)
watch(
  () => props.message.id,
  () => {
    expanded.value = false
  },
)
</script>
<template>
  <header class="reader-message-header">
    <div class="reader-header-summary">
      <span class="reader-avatar" aria-hidden="true">{{ initials }}</span>
      <div class="reader-message-info">
        <div class="reader-sender-line">
          <strong :title="sender.email">{{ sender.name }}</strong>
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
          <div
            v-if="acceptedTags.length || message.serverKeywords?.length"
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
                @click="emit('removeTag', tag.id)"
              >
                <UIcon name="i-lucide-x" /></button
            ></span>
            <span
              v-for="keyword in message.serverKeywords || []"
              :key="keyword"
              class="server-keyword"
              title="Server keyword"
              >{{ keyword }}</span
            >
          </div>
          <time :datetime="message.date">{{ mailHeaderDate(message.date) }}</time>
        </div>
        <div :id="`mail-privacy-${message.id}`" class="reader-privacy-slot" />
      </div>
    </div>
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
  </header>
</template>
