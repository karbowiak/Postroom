<script setup lang="ts">
import { computed, useId } from 'vue'
import type { DropdownMenuItem } from '@nuxt/ui'
import type { BundleExpansion } from '~/composables/useInboxBundles'
import {
  bundleCountDescription,
  bundleCountLabel,
  cardTime,
  inboxDayDate,
  tagIcon,
  type InboxBundle,
} from '~/utils/inbox-cards'
import { mailSender } from '~/utils/mail-presentation'

/**
 * One winning tag on one day. The header expands the members in place; only the menu navigates.
 * A one-message bundle also opens its message directly.
 */
const props = defineProps<{
  bundle: InboxBundle
  day: string
  expansion?: BundleExpansion
  /** The open message, to mark a one-message bundle as current. */
  current?: number
  /** Inbox contexts offer Archive for the bundle. */
  triage: boolean
}>()
const emit = defineEmits<{
  toggle: []
  more: []
  open: [id: number]
  archive: []
  viewAll: []
}>()
const membersId = useId()
const expanded = computed(() => !!props.expansion)
const single = computed(() => props.bundle.total === 1)
const newestSender = computed(() => mailSender(props.bundle.newest.sender).name)
const label = computed(() => `${props.bundle.tag.name}, ${bundleCountDescription(props.bundle)}`)
const menu = computed<DropdownMenuItem[][]>(() => [
  [
    {
      label: expanded.value ? 'Collapse' : 'Expand',
      icon: expanded.value ? 'i-lucide-chevrons-down-up' : 'i-lucide-chevrons-up-down',
      onSelect: () => emit('toggle'),
    },
    {
      label: 'View all with this tag',
      icon: 'i-lucide-tag',
      onSelect: () => emit('viewAll'),
    },
  ],
  ...(props.triage
    ? [
        [
          {
            label: `Archive ${props.bundle.total.toLocaleString('en-GB')}…`,
            icon: 'i-lucide-archive',
            onSelect: () => emit('archive'),
          },
        ],
      ]
    : []),
])
</script>

<template>
  <div
    :class="[
      'inbox-bundle',
      `tag-${bundle.tag.color}`,
      { expanded, active: single && current === bundle.newest.id },
    ]"
  >
    <div class="inbox-bundle-head">
      <button
        type="button"
        class="inbox-bundle-toggle"
        :aria-expanded="expanded"
        :aria-controls="membersId"
        :aria-label="`${label}. ${expanded ? 'Collapse' : 'Expand'} bundle`"
        @click="emit('toggle')"
      >
        <span class="inbox-bundle-icon" aria-hidden="true"><UIcon :name="tagIcon(bundle.tag.name)" /></span>
        <strong class="inbox-bundle-name">{{ bundle.tag.name }}</strong>
        <span :class="['inbox-bundle-count', { 'has-unread': bundle.unread }]" aria-hidden="true">{{
          bundleCountLabel(bundle)
        }}</span>
        <UIcon
          v-if="bundle.starred"
          name="i-lucide-flag"
          class="inbox-bundle-star"
          title="Has flagged messages"
        />
        <span class="inbox-bundle-spacer" />
        <time
          class="inbox-bundle-time"
          :datetime="bundle.newest.date"
          :title="inboxDayDate(day)"
          aria-hidden="true"
          >{{ cardTime(bundle.newest.date) }}</time
        >
        <UIcon
          :name="expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
          class="inbox-bundle-chevron"
        />
      </button>
      <UDropdownMenu :items="menu" :content="{ align: 'end' }">
        <UButton
          icon="i-lucide-ellipsis"
          variant="ghost"
          color="neutral"
          size="sm"
          class="inbox-bundle-menu"
          :aria-label="`${bundle.tag.name} bundle actions`"
        />
      </UDropdownMenu>
    </div>
    <template v-if="!expanded">
      <button
        v-if="single"
        type="button"
        class="inbox-bundle-latest"
        :data-message-id="bundle.newest.id"
        :aria-current="current === bundle.newest.id ? 'true' : undefined"
        @click="emit('open', bundle.newest.id)"
      >
        <strong>{{ newestSender }}</strong><span>{{ bundle.newest.subject || '(No subject)' }}</span>
      </button>
      <div v-else class="inbox-bundle-latest" @click="emit('toggle')">
        <strong>{{ newestSender }}</strong><span>{{ bundle.newest.subject || '(No subject)' }}</span>
      </div>
    </template>
    <div
      v-else
      :id="membersId"
      class="inbox-bundle-members"
      role="group"
      :aria-label="`${bundle.tag.name} messages`"
    >
      <slot />
      <div v-if="expansion?.loading && !expansion.messages.length" class="inbox-bundle-loading" role="status">
        <USkeleton v-for="n in Math.min(bundle.total, 3)" :key="n" class="h-12 w-full" />
        <span class="sr-only">Loading {{ bundle.tag.name }} messages</span>
      </div>
      <UAlert v-if="expansion?.error" color="error" variant="soft" :description="expansion.error" />
      <UButton
        v-if="expansion?.nextCursor"
        variant="ghost"
        color="neutral"
        size="sm"
        class="inbox-bundle-more"
        icon="i-lucide-chevrons-down"
        :loading="expansion.loading"
        @click="emit('more')"
        >Show more {{ bundle.tag.name }}</UButton
      >
    </div>
  </div>
</template>

<style scoped>
@layer postroom {
  .inbox-bundle {
    margin-block: 4px;
    background: var(--ui-bg);
    border: 1px solid var(--line);
    border-radius: var(--radius-card);
  }

  .inbox-bundle.active {
    background: var(--selected);
    border-color: var(--selected-ring);
  }

  .inbox-bundle-head {
    display: flex;
    gap: 4px;
    align-items: center;
    padding: 4px 4px 0 6px;
  }

  .inbox-bundle-toggle {
    display: flex;
    flex: 1;
    gap: 8px;
    align-items: center;
    min-width: 0;
    min-height: 40px;
    padding-inline: 4px;
    color: var(--ui-text-highlighted);
    text-align: left;
    cursor: pointer;
    border-radius: var(--radius-row);
  }

  .inbox-bundle-toggle:hover {
    background: var(--hover);
  }

  .inbox-bundle-icon {
    display: grid;
    flex-shrink: 0;
    place-items: center;
    width: 28px;
    height: 28px;
    color: var(--tag-fg);
    background: color-mix(in sRGB, var(--tag-fg) 14%, transparent);
    border-radius: 8px;
  }

  .inbox-bundle-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 14px;
    font-weight: 650;
    white-space: nowrap;
  }

  .inbox-bundle-count {
    flex-shrink: 0;
    padding: 0 8px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    line-height: 20px;
    color: var(--muted);
    background: var(--subtle);
    border-radius: 999px;
  }

  .inbox-bundle-count.has-unread {
    color: var(--tag-fg);
    background: color-mix(in sRGB, var(--tag-fg) 14%, transparent);
  }

  .inbox-bundle-star {
    flex-shrink: 0;
    width: 13px;
    height: 13px;
    color: var(--c-yellow, #ba850f);
  }

  .inbox-bundle-spacer {
    flex: 1;
  }

  .inbox-bundle-time {
    flex-shrink: 0;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--muted);
  }

  .inbox-bundle-chevron {
    flex-shrink: 0;
    color: var(--muted);
  }

  /* The newest member: sender and subject in one inset line, as tall as one text row. */
  .inbox-bundle-latest {
    display: flex;
    gap: 8px;
    align-items: baseline;
    width: calc(100% - 20px);
    min-width: 0;
    padding: 6px 10px;
    margin: 4px 10px 10px;
    font-size: 13px;
    line-height: 19px;
    text-align: left;
    cursor: pointer;
    background: color-mix(in oklab, var(--subtle) 70%, transparent);
    border: 1px solid var(--line);
    border-radius: var(--radius-row);
  }

  .inbox-bundle-latest strong {
    flex-shrink: 0;
    max-width: 50%;
    overflow: hidden;
    text-overflow: ellipsis;
    font-weight: 600;
    color: var(--ui-text-highlighted);
    white-space: nowrap;
  }

  .inbox-bundle-latest span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--muted);
    white-space: nowrap;
  }

  .inbox-bundle-members {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    padding: 4px 4px 6px;
  }

  .inbox-bundle-loading {
    display: grid;
    gap: 6px;
    padding: 4px 6px;
  }

  .inbox-bundle-more {
    justify-self: start;
    margin-inline-start: 22px;
  }

  /* The narrowest phones keep the bundle name and counts; the time is on each member. */
  @container (width < 330px) {
    .inbox-bundle-time {
      display: none;
    }

    .inbox-bundle-members :deep(.message-list-tags) {
      display: none;
    }
  }

  @container (width < 360px) {
    .inbox-bundle-latest {
      flex-direction: column;
      gap: 0;
    }

    .inbox-bundle-latest strong {
      max-width: 100%;
    }
  }
}
</style>
