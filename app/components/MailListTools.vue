<script setup lang="ts">
import { computed } from 'vue'
import SegmentedControl from './SegmentedControl.vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import type { InboxView } from '~/composables/useInboxView'
import { tagIcon } from '~/utils/inbox-cards'
import type { TagColor } from '../../shared/tag-library'

/** The mail toolbar in place of the tag strip: tag filter, Needs review and the Inbox view. */
const props = defineProps<{
  tags: readonly { id: number; name: string; color: TagColor; count?: number }[]
  tagFilter?: number
  reviewCount: number
  reviewActive: boolean
  /** The view switch appears in Inbox contexts only. */
  view?: InboxView
}>()
const emit = defineEmits<{ tag: [id: number | undefined]; review: []; view: [view: InboxView] }>()

const activeTag = computed(() => props.tags.find(tag => tag.id === props.tagFilter))
const items = computed<DropdownMenuItem[][]>(() => [
  ...(activeTag.value
    ? [[{ label: 'Clear tag filter', icon: 'i-lucide-x', onSelect: () => emit('tag', undefined) }]]
    : []),
  props.tags.length
    ? props.tags.map(tag => ({
        label: tag.name,
        icon: tagIcon(tag.name),
        type: 'checkbox' as const,
        checked: tag.id === props.tagFilter,
        class: `tag-filter-item tag-${tag.color}`,
        suffix: tag.count ? tag.count.toLocaleString('en-GB') : undefined,
        onSelect: () => emit('tag', tag.id === props.tagFilter ? undefined : tag.id),
      }))
    : [{ label: 'No tags yet', type: 'label' as const }],
])
const views = [
  { label: 'Cards', value: 'cards', icon: 'i-lucide-layout-list' },
  { label: 'Classic', value: 'classic', icon: 'i-lucide-list' },
] as const
</script>

<template>
  <div class="mail-list-tools">
    <UDropdownMenu :items="items" :content="{ align: 'start' }" :ui="{ content: 'max-h-[60dvh]' }">
      <UButton
        :icon="activeTag ? tagIcon(activeTag.name) : 'i-lucide-tag'"
        :variant="activeTag ? 'soft' : 'ghost'"
        color="neutral"
        :class="['mail-tool', activeTag && `tag-${activeTag.color}`, { 'is-active': activeTag }]"
        :aria-label="activeTag ? `Tag filter: ${activeTag.name}. Change tag filter` : 'Filter by tag'"
        trailing-icon="i-lucide-chevron-down"
        ><span class="mail-tool-label">{{ activeTag?.name || 'Filter by tag' }}</span></UButton
      >
    </UDropdownMenu>
    <UButton
      icon="i-lucide-sparkles"
      :variant="reviewActive ? 'soft' : 'ghost'"
      color="neutral"
      class="mail-tool"
      :aria-pressed="reviewActive"
      :aria-label="`Needs review, ${reviewCount.toLocaleString('en-GB')} messages`"
      @click="emit('review')"
      ><span class="mail-tool-label">Needs review</span
      ><span class="mail-tool-count">{{ reviewCount.toLocaleString('en-GB') }}</span></UButton
    >
    <span class="mail-tools-spacer" />
    <SegmentedControl
      v-if="view"
      class="mail-view-switch"
      label="Inbox view"
      :items="views"
      :model-value="view"
      @update:model-value="emit('view', $event)"
    >
      <template #item="{ item }"
        ><UIcon :name="item.icon" /><span class="mail-tool-label">{{ item.label }}</span></template
      >
    </SegmentedControl>
  </div>
</template>

<style scoped>
@layer postroom {
  .mail-list-tools {
    display: flex;
    flex: 1;
    gap: 6px;
    align-items: center;
    min-width: 0;
    container: mail-tools / inline-size;
  }

  .mail-tools-spacer {
    flex: 1;
  }

  .mail-tool {
    flex-shrink: 0;
    min-height: 36px;
  }

  .mail-tool.is-active {
    color: var(--tag-fg);
  }

  .mail-tool-label {
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mail-tool-count {
    min-width: 20px;
    padding: 0 6px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    line-height: 18px;
    color: var(--muted);
    text-align: center;
    background: var(--subtle);
    border-radius: 999px;
  }

  .mail-view-switch {
    flex-shrink: 0;
  }

  .mail-view-switch :deep(button) {
    gap: 6px;
    min-height: 36px;
  }

  /* Narrow toolbars keep the icons and counts; the names move to the accessible labels. */
  @container mail-tools (width < 440px) {
    .mail-tool-label {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  }

  @container mail-tools (width < 440px) {
    .mail-tool.is-active .mail-tool-label {
      position: static;
      width: auto;
      max-width: 96px;
      height: auto;
      clip-path: none;
    }
  }
}
</style>
