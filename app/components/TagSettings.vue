<script setup lang="ts">
const emit = defineEmits<{ changed: [] }>()
const { data, refresh } = await useFetch('/api/tags')
const editId = ref<number | null>(null)
const open = ref(false)
const busy = ref(false)
const error = ref('')
const empty = () => ({ name: '', color: 'emerald' as string, description: '', bundle: true })
const draft = ref(empty())
const colors = ['emerald', 'amber', 'sky', 'violet', 'rose', 'blue', 'neutral']
async function retryMirroring() {
  try {
    await $fetch('/api/mail/labels/retry', { method: 'POST' })
    await refresh()
  } catch (e: any) {
    error.value = e.data?.message || 'Could not retry label mirroring.'
  }
}
function edit(tag?: any) {
  editId.value = tag?.id || null
  draft.value = tag
    ? { name: tag.name, color: tag.color, description: tag.description, bundle: tag.bundle }
    : empty()
  open.value = true
  error.value = ''
}
async function save() {
  busy.value = true
  error.value = ''
  try {
    if (editId.value) await $fetch(`/api/tags/${editId.value}`, { method: 'PUT', body: draft.value as any })
    else await $fetch('/api/tags', { method: 'POST', body: draft.value as any })
    open.value = false
    await refresh()
    emit('changed')
  } catch (e: any) {
    error.value = e.data?.message || 'Could not save this tag. Try again.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="tag-settings" aria-labelledby="tag-heading">
    <div class="settings-section-heading">
      <div>
        <h2 id="tag-heading" class="sr-only">Tags &amp; bundles</h2>
        <p class="muted">Tag descriptions guide the classifier. Bundles are saved views of accepted tags.</p>
      </div>
      <UButton icon="i-lucide-plus" variant="soft" @click="edit()">New tag</UButton>
    </div>
    <div class="tag-definition-list">
      <div v-for="tag in data?.tags" :key="tag.id" class="tag-definition">
        <span :class="['mail-tag', `tag-${tag.color}`]">{{ tag.name }}</span
        ><span class="muted">{{ tag.bundle ? 'Bundle' : 'Tag' }}</span
        ><UButton
          variant="ghost"
          color="neutral"
          size="sm"
          :aria-label="`Edit ${tag.name}`"
          @click="edit(tag)"
          >Edit</UButton
        >
      </div>
    </div>
    <p class="muted" role="status">
      Server mirroring: {{ data?.mirroring.pending || 0 }} pending · {{ data?.mirroring.failed || 0 }} failed.
      Keyword names stay stable when you rename a label.
    </p>
    <UButton v-if="data?.mirroring.failed" variant="soft" color="neutral" @click="retryMirroring"
      >Retry failed labels</UButton
    >
    <p v-for="(item, index) in data?.mirroring.errors || []" :key="index" class="error-text">
      {{ item.name }}: {{ item.error }}
    </p>
    <form v-if="open" class="settings-form tag-editor" @submit.prevent="save">
      <h3>{{ editId ? 'Edit tag' : 'New tag' }}</h3>
      <div class="settings-form-grid">
        <UFormField label="Name"
          ><UInput v-model="draft.name" maxlength="40" required class="w-full" /></UFormField
        ><UFormField label="Color"
          ><USelect
            v-model="draft.color"
            :items="colors.map(value => ({ label: value[0]!.toUpperCase() + value.slice(1), value }))"
            class="w-full"
        /></UFormField>
      </div>
      <UFormField label="When to use this tag"
        ><UTextarea
          v-model="draft.description"
          maxlength="500"
          :rows="2"
          placeholder="Describe which messages belong here."
          class="w-full"
      /></UFormField>
      <USwitch v-model="draft.bundle" label="Show as a bundle in mail navigation" />
      <UAlert v-if="error" color="error" variant="soft" :description="error" />
      <div class="settings-actions">
        <UButton type="submit" :loading="busy">Save tag</UButton
        ><UButton variant="ghost" color="neutral" @click="open = false">Cancel</UButton>
      </div>
    </form>
    <h3 class="server-keyword-heading">Server keywords</h3>
    <p class="muted settings-note">
      Raw IMAP keywords are shown as supplied by your server. Local tags are stored independently.
    </p>
    <div class="server-keyword-list">
      <span v-for="item in data?.serverKeywords" :key="item.keyword" class="server-keyword"
        >{{ item.keyword }} <span class="muted">{{ item.count.toLocaleString('en-GB') }}</span></span
      >
      <p v-if="!data?.serverKeywords.length" class="muted">No custom keywords in the current index.</p>
    </div>
  </section>
</template>
