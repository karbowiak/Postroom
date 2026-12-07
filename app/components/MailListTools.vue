<script setup lang="ts">
import { computed } from 'vue'
import SegmentedControl from './SegmentedControl.vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import type { InboxView } from '~/composables/useInboxView'
import { tagIcon } from '~/utils/inbox-cards'
import type { TagColor } from '../../shared/tag-library'

/**
 * Tag filter, Needs review and the Inbox view. `compact` fits the message list header: icons with
 * tooltips, names in the accessible labels, and the active tag's name kept visible.
 */
const props = defineProps<{
  tags: readonly { id: number; name: string; color: TagColor; count?: number }[]
  tagFilter?: number
  reviewCount: number
  reviewActive: boolean
  /** The view switch appears in Inbox contexts only. */
  view?: InboxView
  compact?: boolean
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
const tagLabel = computed(() =>
  activeTag.value ? `Tag filter: ${activeTag.value.name}. Change tag filter` : 'Filter by tag',
)
const reviewLabel = computed(() => `Needs review, ${props.reviewCount.toLocaleString('en-GB')} messages`)
const views = [
  { label: 'Cards', value: 'cards', icon: 'i-lucide-layout-list' },
  { label: 'Classic', value: 'classic', icon: 'i-lucide-list' },
] as const
// The narrowest list header has room for one button that switches to the other view.
const otherView = computed(() => views.find(item => item.value !== props.view)!)
const toggleLabel = computed(
  () => `Inbox view: ${props.view === 'cards' ? 'Cards' : 'Classic'}. Switch to ${otherView.value.label}`,
)
</script>

<template>
  <div :class="['mail-list-tools', { 'is-compact': compact }]">
    <UDropdownMenu :items="items" :content="{ align: 'start' }" :ui="{ content: 'max-h-[60dvh]' }">
      <UButton
        :icon="activeTag ? tagIcon(activeTag.name) : 'i-lucide-tag'"
        :variant="activeTag ? 'soft' : 'ghost'"
        color="neutral"
        :class="['mail-tool', activeTag && `tag-${activeTag.color}`, { 'is-active': activeTag }]"
        :size="compact ? 'sm' : 'md'"
        :aria-label="tagLabel"
        :title="tagLabel"
        :trailing-icon="compact ? undefined : 'i-lucide-chevron-down'"
        ><span class="mail-tool-label">{{ activeTag?.name || 'Filter by tag' }}</span></UButton
      >
    </UDropdownMenu>
    <UButton
      icon="i-lucide-sparkles"
      :variant="reviewActive ? 'soft' : 'ghost'"
      color="neutral"
      class="mail-tool"
      :size="compact ? 'sm' : 'md'"
      :aria-pressed="reviewActive"
      :aria-label="reviewLabel"
      :title="reviewLabel"
      @click="emit('review')"
      ><span class="mail-tool-label">Needs review</span
      ><span class="mail-tool-count">{{ reviewCount.toLocaleString('en-GB') }}</span></UButton
    >
    <span v-if="!compact" class="mail-tools-spacer" />
    <SegmentedControl
      v-if="view"
      class="mail-view-switch"
      label="Inbox view"
      :items="views"
      :model-value="view"
      @update:model-value="emit('view', $event)"
    >
      <template #item="{ item }"
        ><UIcon :name="item.icon" :title="`${item.label} view`" /><span class="mail-tool-label">{{
          item.label
        }}</span></template
      >
    </SegmentedControl>
    <UButton
      v-if="view && compact"
      class="mail-tool mail-view-toggle"
      :icon="otherView.icon"
      variant="ghost"
      color="neutral"
      size="sm"
      :aria-label="toggleLabel"
      :title="toggleLabel"
      @click="emit('view', otherView.value)"
    />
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
    font-size: var(--text-meta);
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

  .mail-view-toggle {
    display: none;
  }

  /* A phone-width list column: one view button in place of the two-part switch. */
  @container (width < 520px) {
    .is-compact .mail-view-switch {
      display: none;
    }

    .is-compact .mail-view-toggle {
      display: inline-flex;
    }
  }

  /* The title already names the tag filter, so a column that cannot fit both keeps the title. */
  @container (width < 460px) {
    .mail-list-tools.is-compact .mail-tool.is-active .mail-tool-label {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  }

  .is-compact {
    flex: 0 1 auto;
    gap: 2px;
    container: none;
  }

  .is-compact .mail-tool,
  .is-compact .mail-view-switch :deep(button) {
    min-height: 30px;
  }

  .is-compact .mail-view-switch :deep(button) {
    padding-inline: 8px;
  }

  .is-compact .mail-view-switch {
    margin-left: 4px;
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

    .mail-tool.is-active .mail-tool-label {
      position: static;
      width: auto;
      max-width: 96px;
      height: auto;
      clip-path: none;
    }
  }

  .is-compact .mail-tool-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .is-compact .mail-tool.is-active .mail-tool-label {
    position: static;
    width: auto;
    max-width: 88px;
    height: auto;
    clip-path: none;
  }
}
</style>
