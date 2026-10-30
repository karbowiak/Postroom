<script setup lang="ts">
const props = defineProps<{ messageIds: number[]; tags: { id: number; name: string; color: string }[] }>()
const emit = defineEmits<{ changed: [] }>()
const busy = ref(false)
const error = ref('')
async function change(tagId: number, action: 'apply' | 'remove') {
  busy.value = true
  error.value = ''
  try {
    await $fetch('/api/mail/tags', { method: 'POST', body: { messageIds: props.messageIds, tagId, action } })
    emit('changed')
  } catch (e: any) {
    error.value = e.data?.message || 'Could not update tags. Try again.'
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <UPopover>
    <UButton icon="i-lucide-tags" variant="soft" :disabled="!messageIds.length"
      >Tag<template v-if="messageIds.length > 1"> {{ messageIds.length }} messages</template></UButton
    >
    <template #content
      ><div class="tag-menu">
        <p class="tag-menu-title">
          Local tags · {{ messageIds.length }} {{ messageIds.length === 1 ? 'message' : 'messages' }}
        </p>
        <div v-for="tag in tags" :key="tag.id" class="tag-menu-row">
          <UButton variant="ghost" color="neutral" :disabled="busy" @click="change(tag.id, 'apply')"
            ><span :class="['tag-dot', `tag-${tag.color}`]" />{{ tag.name }}</UButton
          ><UButton
            icon="i-lucide-minus"
            variant="ghost"
            color="neutral"
            size="sm"
            :disabled="busy"
            :aria-label="`Remove ${tag.name} from selection`"
            @click="change(tag.id, 'remove')"
          />
        </div>
        <p v-if="error" role="alert" class="error-text">{{ error }}</p>
        <NuxtLink to="/settings?section=tags" class="tag-menu-settings">Manage tags in Settings</NuxtLink>
      </div></template
    >
  </UPopover>
</template>
