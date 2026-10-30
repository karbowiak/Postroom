<script setup lang="ts">
import { computed, ref } from 'vue'
import { mailBodySegments } from '~/utils/mail-presentation'
const props = defineProps<{ text: string }>()
const original = ref(false)
const segments = computed(() => mailBodySegments(props.text))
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
