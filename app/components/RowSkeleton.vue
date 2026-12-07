<script setup lang="ts">
/**
 * Placeholder rows in the shape of the rows they stand in for, so the list does not jump when
 * the content arrives (docs/design.md: Speed and feedback).
 */
withDefaults(
  defineProps<{
    rows?: number
    /** A round avatar for people, a rounded tile for files, or nothing. */
    lead?: 'avatar' | 'tile' | 'none'
    lines?: 2 | 3
    /** Each row as a card on the list background, like the mail and file lists. */
    card?: boolean
  }>(),
  { rows: 6, lead: 'avatar', lines: 3, card: false },
)

// Varied line lengths read as text, not as a striped bar.
const widths = [
  ['38%', '82%', '64%'],
  ['52%', '70%', '88%'],
  ['30%', '90%', '58%'],
  ['46%', '76%', '70%'],
]
</script>

<template>
  <div :class="['row-skeleton', { 'is-card': card }]" role="status" aria-label="Loading">
    <div v-for="row in rows" :key="row" class="row-skeleton-row">
      <USkeleton v-if="lead !== 'none'" :class="['row-skeleton-lead', `is-${lead}`]" />
      <div class="row-skeleton-lines">
        <USkeleton
          v-for="line in lines"
          :key="line"
          class="row-skeleton-line"
          :style="{ width: widths[(row - 1) % widths.length]![line - 1] }"
        />
      </div>
    </div>
  </div>
</template>

<style>
.row-skeleton {
  display: grid;
  gap: 0;
}

.row-skeleton.is-card {
  gap: 6px;
}

.row-skeleton-row {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 12px;
}

.row-skeleton:not(.is-card) > .row-skeleton-row + .row-skeleton-row {
  border-top: 1px solid var(--line);
}

.row-skeleton.is-card > .row-skeleton-row {
  background: var(--row-card);
  border-radius: var(--radius-card);
  box-shadow: var(--row-card-shadow);
}

.row-skeleton-lead {
  flex-shrink: 0;
  width: 32px;
  height: 32px;
}

.row-skeleton-lead.is-avatar {
  border-radius: 50%;
}

.row-skeleton-lead.is-tile {
  border-radius: var(--radius-control);
}

.row-skeleton-lines {
  display: grid;
  flex: 1;
  gap: 8px;
  padding-top: 2px;
}

.row-skeleton-line {
  height: 10px;
  border-radius: 999px;
}
</style>
