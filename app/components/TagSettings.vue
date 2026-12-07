<script setup lang="ts">
import { useQueryCache } from '@pinia/colada'
import { useAccountId, useTagsQuery } from '~/composables/useAccountQuery'
import { useTagPriority } from '~/composables/useTagPriority'
import { useDropTarget } from '~/composables/useDropTarget'
import { tagIcon } from '~/utils/inbox-cards'
import { RadioGroupItem } from 'reka-ui'
import ChoiceGroup from './ChoiceGroup.vue'
import SettingsGroup from './SettingsGroup.vue'
import { requestErrorMessage as message } from '~/utils/request-error'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { type TagColor, type TagPreset, tagColors, tagLibrary } from '../../shared/tag-library'

type Draft = { name: string; color: TagColor; description: string; bundle: boolean }

const query = useTagsQuery()
const { data, refetch: refresh } = query
type Tag = NonNullable<typeof data.value>['tags'][number]
await query.refresh()
const toast = useToast()
const cache = useQueryCache()
const tagsKey = [useAccountId(), 'tags']
const priority = useTagPriority(() => data.value?.tags, {
  refresh,
  stored: tags => {
    if (data.value) cache.setQueryData(tagsKey, { ...data.value, tags })
  },
})
const { rows, conflict, announcement } = priority
// Drag a row by its handle; the keyboard uses Move up and Move down.
const dragType = 'application/x-postroom-tag'
const drop = useDropTarget<number, number>({
  accepts: event => !!event.dataTransfer?.types.includes(dragType),
  read: event => {
    const index = Number(event.dataTransfer?.getData(dragType))
    return Number.isInteger(index) ? index : null
  },
})
function dragStart(event: DragEvent, index: number) {
  event.dataTransfer?.setData(dragType, String(index))
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}
const tagList = useTemplateRef<HTMLOListElement>('tagList')
async function move(index: number, delta: number) {
  priority.moveTo(index, index + delta)
  await nextTick()
  // Keep focus on the moved row: the same button, or the other one when the row reached an end.
  const row = tagList.value?.children[index + delta]
  const same = row?.querySelector<HTMLButtonElement>(delta < 0 ? '.tag-move-up' : '.tag-move-down')
  const other = row?.querySelector<HTMLButtonElement>(delta < 0 ? '.tag-move-down' : '.tag-move-up')
  ;(same && !same.disabled ? same : other)?.focus()
}
const editId = ref<number | null>(null)
const open = ref(false)
const { busy, error, act } = useSettingsAction()
const adding = ref<string | null>(null)
const empty = (): Draft => ({ name: '', color: 'emerald', description: '', bundle: true })
const draft = ref<Draft>(empty())

const retryMirroring = () =>
  act(
    'retry',
    async () => {
      await $fetch('/api/mail/labels/retry', { method: 'POST' })
      await refresh()
    },
    'Could not retry tag mirroring.',
  )
function edit(tag?: Tag) {
  editId.value = tag?.id || null
  draft.value = tag
    ? { name: tag.name, color: tag.color, description: tag.description, bundle: tag.bundle }
    : empty()
  open.value = true
  error.value = ''
}
const save = () =>
  act(
    'save',
    async () => {
      if (editId.value) await $fetch(`/api/tags/${editId.value}`, { method: 'PUT', body: draft.value })
      else await $fetch('/api/tags', { method: 'POST', body: draft.value })
      open.value = false
      await refresh()
    },
    'Could not save this tag. Try again.',
  )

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
    }
  }
}
const label = (value: string) => value[0]!.toUpperCase() + value.slice(1)
</script>

<template>
  <SettingsGroup
    class="tag-settings setting-group-padded"
    title-hidden
    title="Tags &amp; bundles"
    description="Tag descriptions guide the classifier, so say what belongs and what does not. Higher tags win: a message with several tags joins the bundle of the highest one that groups in the inbox."
    :autosave="priority.autosave"
  >
    <template #actions>
      <UButton icon="i-lucide-plus" variant="soft" @click="edit()">New tag</UButton>
    </template>

    <UAlert
      v-if="conflict"
      color="warning"
      variant="soft"
      icon="i-lucide-refresh-cw"
      :description="conflict"
    />
    <ol ref="tagList" class="tag-rows" aria-label="Tag priority, highest first">
      <li
        v-for="(tag, index) in rows"
        :key="tag.id"
        :class="['tag-row', { 'is-drop-target': drop.target.value === index }]"
        @dragover="drop.over($event, index)"
        @dragleave="drop.leave"
        @drop="drop.drop($event, from => priority.moveTo(from, index))"
      >
        <span
          class="tag-drag-handle"
          draggable="true"
          tabindex="-1"
          :title="`Drag to reorder ${tag.name}`"
          aria-hidden="true"
          @dragstart="dragStart($event, index)"
          ><UIcon name="i-lucide-grip-vertical"
        /></span>
        <span :class="['mail-tag', 'tag-row-name', `tag-${tag.color}`]"
          ><UIcon :name="tagIcon(tag.name)" />{{ tag.name }}</span
        >
        <span class="tag-row-description" :title="tag.description">{{
          tag.description || 'No description: the classifier only sees the name.'
        }}</span>
        <span class="tag-row-meta">
          {{ tag.count.toLocaleString('en-GB') }} tagged<template v-if="tag.suggestions">
            · {{ tag.suggestions }} suggested</template
          >
        </span>
        <USwitch
          class="tag-row-group"
          :model-value="tag.bundle"
          label="Group in inbox"
          :aria-label="`Group ${tag.name} in inbox`"
          @update:model-value="priority.setBundle(tag.id, $event)"
        />
        <span class="tag-row-actions">
          <UButton
            class="tag-move-up"
            icon="i-lucide-arrow-up"
            variant="ghost"
            color="neutral"
            size="sm"
            :aria-label="`Move ${tag.name} up`"
            :disabled="index === 0"
            @click="move(index, -1)"
          />
          <UButton
            class="tag-move-down"
            icon="i-lucide-arrow-down"
            variant="ghost"
            color="neutral"
            size="sm"
            :aria-label="`Move ${tag.name} down`"
            :disabled="index === rows.length - 1"
            @click="move(index, 1)"
          />
          <UButton
            variant="ghost"
            color="neutral"
            size="sm"
            :aria-label="`Edit ${tag.name}`"
            @click="edit(data?.tags.find(item => item.id === tag.id))"
            >Edit</UButton
          >
        </span>
      </li>
    </ol>
    <p class="sr-only" aria-live="polite">{{ announcement }}</p>

    <form v-if="open" class="settings-form tag-editor" @submit.prevent="save">
      <h3>{{ editId ? 'Edit tag' : 'New tag' }}</h3>
      <UFormField label="Name"
        ><UInput v-model="draft.name" maxlength="40" required class="w-full"
      /></UFormField>
      <UFormField label="Colour">
        <ChoiceGroup v-model="draft.color" class="tag-swatches" label="Tag colour">
          <RadioGroupItem
            v-for="color in tagColors"
            :key="color"
            type="button"
            :aria-label="label(color)"
            :title="label(color)"
            :class="['tag-swatch', `tag-${color}`, { active: draft.color === color }]"
            :value="color"
          />
          <span :class="['mail-tag', `tag-${draft.color}`]">{{ draft.name || 'Preview' }}</span>
        </ChoiceGroup>
      </UFormField>
      <UFormField label="When to use this tag"
        ><UTextarea
          v-model="draft.description"
          maxlength="500"
          :rows="2"
          placeholder="Describe which messages belong here, and which look similar but do not."
          class="w-full"
      /></UFormField>
      <USwitch v-model="draft.bundle" label="Group in inbox" />
      <div class="settings-actions">
        <UButton type="submit" :loading="busy === 'save'">Save tag</UButton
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
      >Retry failed tags</UButton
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
  </SettingsGroup>
</template>

<style scoped>
.tag-rows {
  display: grid;
  padding: 0;
  margin: 0 0 8px;
  container-type: inline-size;
  list-style: none;
}

.tag-row {
  display: grid;
  grid-template-columns: auto 140px minmax(0, 1fr) auto auto auto;
  gap: 12px;
  align-items: center;
  min-height: 52px;
  border-bottom: 1px solid var(--line);
}

.tag-row.is-drop-target {
  box-shadow: inset 0 2px 0 var(--accent);
}

.tag-row > .mail-tag {
  justify-self: start;
}

.tag-drag-handle {
  display: grid;
  place-items: center;
  width: 24px;
  height: 36px;
  color: var(--muted);
  cursor: grab;
}

.tag-row-actions {
  display: flex;
  gap: 2px;
  align-items: center;
}

.tag-row-group {
  white-space: nowrap;
}

/* The switch label matches the row's 13px text, not the switch's default size. */
.tag-row-group :deep(label) {
  font-size: var(--text-small);
  font-weight: 400;
}

.tag-row-description {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--text-meta);
  color: var(--muted);
  white-space: nowrap;
}

.tag-row-meta {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--text-meta);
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
  font-size: var(--text-small);
  color: var(--tag-fg);
}

.tag-preset-copy p {
  margin-top: 2px;
  font-size: var(--text-meta);
  line-height: 1.45;
  color: var(--muted);
}

/* Narrow lists keep each tag on one line: handle, tag, its inbox switch, then order and Edit.
   The switch keeps its name for assistive technology; the list intro explains it. */
@container (width < 640px) {
  .tag-row {
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    gap: 8px;
    padding-block: 6px;
  }

  .tag-row-description,
  .tag-row-meta {
    display: none;
  }

  .tag-row-group {
    grid-area: 1 / 3;
  }

  .tag-row-group :deep([data-slot='wrapper']),
  .tag-row-group :deep(label) {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .tag-row-actions {
    grid-area: 1 / 4;
  }
}
</style>
