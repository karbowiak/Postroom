<script setup lang="ts">
import { computed, ref } from 'vue'
import { mailBodySegments } from '~/utils/mail-presentation'
import { mailLinkUrl, mailtoDraft, type MailtoDraft } from '../../shared/mail-links'
const props = defineProps<{ text: string }>()
const emit = defineEmits<{ composeLink: [draft: MailtoDraft] }>()
const original = ref(false)
const segments = computed(() => mailBodySegments(props.text))
function followLink(event: MouseEvent, href: string) {
  if (!href.startsWith('mailto:')) return
  event.preventDefault()
  const url = mailLinkUrl(href)
  const draft = url && mailtoDraft(url)
  if (draft) emit('composeLink', draft)
}
</script>
<template>
  <div class="mail-message-body">
    <div class="message-text mail-formatted-text">
      <template v-for="(segment, index) in segments" :key="index"
        ><a
          v-if="segment.type === 'link'"
          :href="segment.href"
          :title="segment.href"
          target="_blank"
          rel="noopener noreferrer"
          @click="followLink($event, segment.href)"
          ><UIcon v-if="segment.image" name="i-lucide-image" />{{ segment.text }}</a
        ><template v-else>{{ segment.text }}</template></template
      >
    </div>
    <button class="original-text-toggle" :aria-expanded="original" @click="original = !original">
      {{ original ? 'Hide original text' : 'Show original text'
      }}<UIcon :name="original ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
    </button>
    <pre v-if="original" class="message-text original-message-text">{{ text }}</pre>
  </div>
</template>
