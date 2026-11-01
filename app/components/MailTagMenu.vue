<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'
const props = defineProps<{ messageIds: number[]; tags: { id: number; name: string; color: string }[] }>()
const emit = defineEmits<{ changed: [] }>()
const open = ref(false)
const busy = ref(false)
const loading = ref(false)
const error = ref('')
const search = ref('')
const selection = ref<{ total: number; tags: { id: number; selected: number }[] } | null>(null)
const filtered = computed(() =>
  props.tags.filter(tag => tag.name.toLowerCase().includes(search.value.toLowerCase())),
)
function state(id: number): boolean | 'indeterminate' {
  const tag = selection.value?.tags.find(tag => tag.id === id)
  return tag?.selected ? (tag.selected === selection.value?.total ? true : 'indeterminate') : false
}
let generation = 0
async function load() {
  const current = ++generation
  loading.value = true
  error.value = ''
  try {
    const result = await $fetch('/api/mail/labels/selection', {
      method: 'POST',
      body: { messageIds: props.messageIds },
    })
    if (current === generation) selection.value = result
  } catch (e) {
    if (current === generation) error.value = requestErrorMessage(e, 'Could not load labels.')
  } finally {
    if (current === generation) loading.value = false
  }
}
watch([open, () => props.messageIds.join(',')], () => {
  if (open.value && props.messageIds.length) void load()
})
async function change(tagId: number) {
  busy.value = true
  error.value = ''
  try {
    await $fetch('/api/mail/tags', {
      method: 'POST',
      body: { messageIds: props.messageIds, tagId, action: state(tagId) === true ? 'remove' : 'apply' },
    })
    await load()
    emit('changed')
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not update labels. Try again.')
  } finally {
    busy.value = false
  }
}
async function create() {
  busy.value = true
  error.value = ''
  try {
    const tag = await $fetch('/api/tags', {
      method: 'POST',
      body: { name: search.value.trim(), color: 'violet', description: '', bundle: true },
    })
    await $fetch('/api/mail/tags', {
      method: 'POST',
      body: { messageIds: props.messageIds, tagId: tag.id, action: 'apply' },
    })
    search.value = ''
    await load()
    emit('changed')
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not create this label.')
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <UPopover v-model:open="open">
    <UButton
      icon="i-lucide-tags"
      variant="ghost"
      color="neutral"
      class="mail-action"
      data-tone="pink"
      :disabled="!messageIds.length"
      title="Labels"
      aria-label="Label selected mail"
      ><span class="mail-action-label">Labels</span></UButton
    >
    <template #content
      ><div class="mail-label-menu">
        <p class="tag-menu-title">
          Labels · {{ messageIds.length }} {{ messageIds.length === 1 ? 'message' : 'messages' }}
        </p>
        <UInput
          v-model="search"
          icon="i-lucide-search"
          placeholder="Find or create a label"
          aria-label="Find or create a label"
          maxlength="40"
          class="w-full"
        />
        <div class="mail-label-options" :aria-busy="loading">
          <UCheckbox
            v-for="tag in filtered"
            :key="tag.id"
            :model-value="state(tag.id)"
            :disabled="busy || loading || !selection"
            @update:model-value="change(tag.id)"
            ><template #label
              ><span :class="['mail-tag', `tag-${tag.color}`]">{{ tag.name }}</span></template
            ></UCheckbox
          >
          <p v-if="!filtered.length" class="muted">No matching labels.</p>
        </div>
        <UButton
          v-if="search.trim() && !tags.some(tag => tag.name.toLowerCase() === search.trim().toLowerCase())"
          icon="i-lucide-plus"
          variant="soft"
          :loading="busy"
          @click="create"
          >Create “{{ search.trim() }}”</UButton
        >
        <p v-if="error" role="alert" class="error-text">{{ error }}</p>
        <NuxtLink to="/settings?section=tags" class="tag-menu-settings"
          >Manage labels &amp; mirroring</NuxtLink
        >
      </div></template
    >
  </UPopover>
</template>
<style>
.mail-label-menu {
  display: grid;
  gap: 12px;
  width: 290px;
  padding: 16px;
}

.mail-label-options {
  display: grid;
  gap: 12px;
  max-height: 300px;
  padding: 4px 0;
  overflow: auto;
}
</style>
