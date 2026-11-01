<script setup lang="ts">
import { requestErrorMessage as message } from '~/utils/request-error'
import { type TagColor, type TagPreset, tagColors, tagLibrary } from '../../shared/tag-library'

type Tag = {
  id: number
  name: string
  color: TagColor
  description: string
  bundle: boolean
  count: number
  suggestions: number
}
type TagData = {
  tags: Tag[]
  serverKeywords: { keyword: string; count: number }[]
  mirroring: { pending: number; failed: number; errors: { name: string; error: string }[] }
}
type Draft = { name: string; color: TagColor; description: string; bundle: boolean }

const emit = defineEmits<{ changed: [] }>()
const { data, refresh } = await useFetch<TagData>('/api/tags')
const toast = useToast()
const editId = ref<number | null>(null)
const open = ref(false)
const busy = ref(false)
const adding = ref<string | null>(null)
const error = ref('')
const empty = (): Draft => ({ name: '', color: 'emerald', description: '', bundle: true })
const draft = ref<Draft>(empty())

async function retryMirroring() {
  try {
    await $fetch('/api/mail/labels/retry', { method: 'POST' })
    await refresh()
  } catch (e) {
    error.value = message(e, 'Could not retry label mirroring.')
  }
}
function edit(tag?: Tag) {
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
    if (editId.value) await $fetch(`/api/tags/${editId.value}`, { method: 'PUT', body: draft.value })
    else await $fetch('/api/tags', { method: 'POST', body: draft.value })
    open.value = false
    await refresh()
    emit('changed')
  } catch (e) {
    error.value = message(e, 'Could not save this tag. Try again.')
  } finally {
    busy.value = false
  }
}

// Presets whose name is not taken yet (names are unique regardless of case).
const available = computed(() => {
  const taken = new Set((data.value?.tags || []).map(tag => tag.name.toLowerCase()))
  return tagLibrary.filter(preset => !taken.has(preset.name.toLowerCase()))
})
async function addPresets(presets: TagPreset[]) {
  adding.value = presets.length === 1 ? presets[0]!.name : 'all'
  error.value = ''
  let added = 0
  try {
    for (const { name, color, description, bundle } of presets) {
      await $fetch('/api/tags', { method: 'POST', body: { name, color, description, bundle } })
      added++
    }
  } catch (e) {
    error.value = message(e, 'Could not add every tag.')
  } finally {
    adding.value = null
    if (added) {
      toast.add({ title: added === 1 ? `${presets[0]!.name} added` : `${added} tags added` })
      await refresh()
      emit('changed')
    }
  }
}
const label = (value: string) => value[0]!.toUpperCase() + value.slice(1)
</script>

<template>
  <section class="tag-settings" aria-labelledby="tag-heading">
    <div class="settings-section-heading">
      <div>
        <h2 id="tag-heading" class="sr-only">Tags &amp; bundles</h2>
        <p class="muted">
          Tag descriptions guide the classifier, so say what belongs and what does not. Bundles appear as
          shortcuts above the message list.
        </p>
      </div>
      <UButton icon="i-lucide-plus" variant="soft" @click="edit()">New tag</UButton>
    </div>

    <ul class="tag-rows">
      <li v-for="tag in data?.tags" :key="tag.id" class="tag-row">
        <span :class="['mail-tag', `tag-${tag.color}`]">{{ tag.name }}</span>
        <span class="tag-row-description" :title="tag.description">{{
          tag.description || 'No description: the classifier only sees the name.'
        }}</span>
        <span class="tag-row-meta">
          {{ tag.count.toLocaleString('en-GB') }} tagged<template v-if="tag.suggestions">
            · {{ tag.suggestions }} suggested</template
          >
          <UBadge v-if="tag.bundle" size="sm" variant="subtle" color="neutral">Bundle</UBadge>
        </span>
        <UButton variant="ghost" color="neutral" size="sm" :aria-label="`Edit ${tag.name}`" @click="edit(tag)"
          >Edit</UButton
        >
      </li>
    </ul>

    <form v-if="open" class="settings-form tag-editor" @submit.prevent="save">
      <h3>{{ editId ? 'Edit tag' : 'New tag' }}</h3>
      <UFormField label="Name"
        ><UInput v-model="draft.name" maxlength="40" required class="w-full"
      /></UFormField>
      <UFormField label="Colour">
        <div class="tag-swatches" role="radiogroup" aria-label="Tag colour">
          <button
            v-for="color in tagColors"
            :key="color"
            type="button"
            role="radio"
            :aria-checked="draft.color === color"
            :aria-label="label(color)"
            :title="label(color)"
            :class="['tag-swatch', `tag-${color}`, { active: draft.color === color }]"
            @click="draft.color = color"
          />
          <span :class="['mail-tag', `tag-${draft.color}`]">{{ draft.name || 'Preview' }}</span>
        </div>
      </UFormField>
      <UFormField label="When to use this tag"
        ><UTextarea
          v-model="draft.description"
          maxlength="500"
          :rows="2"
          placeholder="Describe which messages belong here, and which look similar but do not."
          class="w-full"
      /></UFormField>
      <USwitch v-model="draft.bundle" label="Show as a bundle in mail navigation" />
      <div class="settings-actions">
        <UButton type="submit" :loading="busy">Save tag</UButton
        ><UButton variant="ghost" color="neutral" @click="open = false">Cancel</UButton>
      </div>
    </form>
    <UAlert v-if="error" color="error" variant="soft" :description="error" />

    <section v-if="available.length" class="tag-library" aria-labelledby="tag-library-heading">
      <div class="tag-library-heading">
        <div>
          <h3 id="tag-library-heading">Tag library</h3>
          <p class="muted settings-note">
            Ready-made tags with descriptions written for the classifier. Every tag adds one question per
            message for decision models (at most 64) and a little to chat prompts, and changing tags restarts
            queued classification.
          </p>
        </div>
        <UButton
          variant="soft"
          color="neutral"
          icon="i-lucide-list-plus"
          :loading="adding === 'all'"
          :disabled="!!adding"
          @click="addPresets(available)"
          >Add all {{ available.length }}</UButton
        >
      </div>
      <div class="tag-library-grid">
        <article
          v-for="preset in available"
          :key="preset.name"
          :class="['tag-preset', `tag-${preset.color}`]"
        >
          <span class="tag-preset-icon"><UIcon :name="preset.icon" /></span>
          <div class="tag-preset-copy">
            <strong>{{ preset.name }}</strong>
            <p>{{ preset.description }}</p>
          </div>
          <UButton
            size="xs"
            variant="ghost"
            color="neutral"
            icon="i-lucide-plus"
            :aria-label="`Add ${preset.name}`"
            :loading="adding === preset.name"
            :disabled="!!adding"
            @click="addPresets([preset])"
          />
        </article>
      </div>
    </section>

    <h3 class="server-keyword-heading">Server mirroring</h3>
    <p class="muted settings-note" role="status">
      {{ data?.mirroring.pending || 0 }} pending · {{ data?.mirroring.failed || 0 }} failed. Tags are copied
      to your mail server as IMAP keywords; keyword names stay stable when you rename a tag.
    </p>
    <UButton v-if="data?.mirroring.failed" variant="soft" color="neutral" @click="retryMirroring"
      >Retry failed labels</UButton
    >
    <p v-for="(item, index) in data?.mirroring.errors || []" :key="index" class="error-text">
      {{ item.name }}: {{ item.error }}
    </p>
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

<style scoped>
.tag-rows {
  display: grid;
  padding: 0;
  margin: 0 0 8px;
  list-style: none;
}

.tag-row {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr) auto auto;
  gap: 12px;
  align-items: center;
  min-height: 44px;
  border-bottom: 1px solid var(--line);
}

.tag-row > .mail-tag {
  justify-self: start;
}

.tag-row-description {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.tag-row-meta {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  white-space: nowrap;
}

.tag-swatches {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.tag-swatch {
  width: 24px;
  height: 24px;
  cursor: pointer;
  background: var(--tag-fg);
  border: 2px solid transparent;
  border-radius: 50%;
  box-shadow: inset 0 0 0 2px var(--ui-bg);
}

.tag-swatch.active {
  border-color: var(--tag-fg);
}

.tag-swatches > .mail-tag {
  margin-left: 8px;
}

.tag-library {
  display: grid;
  gap: 14px;
  padding-block: 24px;
  margin-block: 8px 16px;
  border-bottom: 1px solid var(--line);
}

.tag-library-heading {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: flex-start;
  justify-content: space-between;
}

.tag-library-heading h3 {
  font-weight: 600;
  color: var(--ui-text-highlighted);
}

.tag-library-heading > div {
  flex: 1 1 320px;
}

.tag-library-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 10px;
}

.tag-preset {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 10px;
  align-items: start;
  padding: 12px;
  background: color-mix(in oklab, var(--subtle) 60%, transparent);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.tag-preset-icon {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  color: var(--tag-fg);
  background: color-mix(in sRGB, var(--tag-fg) 14%, transparent);
  border-radius: 8px;
}

.tag-preset-copy strong {
  font-size: 13px;
  color: var(--tag-fg);
}

.tag-preset-copy p {
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--muted);
}

@media (width <= 640px) {
  .tag-row {
    grid-template-columns: auto minmax(0, 1fr) auto;
    padding-block: 6px;
  }

  .tag-row-description {
    grid-row: 2;
    grid-column: 1 / -1;
  }
}
</style>
