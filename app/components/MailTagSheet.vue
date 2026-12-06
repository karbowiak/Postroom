<script setup lang="ts">
import { computed } from 'vue'
import type { MailSummary } from '../../shared/mail'

export type TagSheetAction = 'apply' | 'accept' | 'reject' | 'remove'
/**
 * The phone's tag editor for one message: a bottom sheet with full-size targets to accept or reject
 * suggestions, remove applied tags and add others.
 */
const props = defineProps<{
  tags: NonNullable<MailSummary['tags']>
  available: { id: number; name: string; color: string }[]
}>()
const emit = defineEmits<{ review: [id: number, action: TagSheetAction] }>()
const open = defineModel<boolean>('open', { default: false })
const suggested = computed(() => props.tags.filter(tag => tag.state === 'suggested'))
const applied = computed(() => props.tags.filter(tag => tag.state === 'accepted'))
const others = computed(() => props.available.filter(tag => !props.tags.some(own => own.id === tag.id)))
const score = (value?: number | null) => `${Math.round((value ?? 0) * 100)}%`
</script>

<template>
  <UDrawer
    v-model:open="open"
    title="Tags"
    description="Accept, remove or add tags for this message."
    :ui="{ content: 'tag-sheet', body: 'tag-sheet-body', description: 'sr-only' }"
  >
    <template #body>
      <section v-if="suggested.length" class="tag-sheet-section" aria-labelledby="tag-sheet-suggested">
        <h3 id="tag-sheet-suggested" class="side-nav-section">Suggested</h3>
        <div v-for="tag in suggested" :key="tag.id" class="tag-sheet-row">
          <span :class="['mail-tag', 'reader-suggestion', `tag-${tag.color}`]"
            ><UIcon name="i-lucide-sparkles" />{{ tag.name }}</span
          ><span class="tag-sheet-score">{{ score(tag.score) }}</span>
          <UButton
            icon="i-lucide-check"
            variant="soft"
            :aria-label="`Accept suggested tag ${tag.name}`"
            @click="emit('review', tag.id, 'accept')"
            >Accept</UButton
          >
          <UButton
            icon="i-lucide-x"
            variant="ghost"
            color="neutral"
            :aria-label="`Dismiss suggested tag ${tag.name}`"
            @click="emit('review', tag.id, 'reject')"
          />
        </div>
      </section>
      <section v-if="applied.length" class="tag-sheet-section" aria-labelledby="tag-sheet-applied">
        <h3 id="tag-sheet-applied" class="side-nav-section">On this message</h3>
        <div v-for="tag in applied" :key="tag.id" class="tag-sheet-row">
          <span :class="['mail-tag', `tag-${tag.color}`]">{{ tag.name }}</span>
          <UButton
            icon="i-lucide-x"
            variant="ghost"
            color="neutral"
            :aria-label="`Remove ${tag.name}`"
            @click="emit('review', tag.id, 'remove')"
            >Remove</UButton
          >
        </div>
      </section>
      <section v-if="others.length" class="tag-sheet-section" aria-labelledby="tag-sheet-add">
        <h3 id="tag-sheet-add" class="side-nav-section">Add a tag</h3>
        <button
          v-for="tag in others"
          :key="tag.id"
          type="button"
          class="tag-sheet-row tag-sheet-add"
          :aria-label="`Add ${tag.name}`"
          @click="emit('review', tag.id, 'apply')"
        >
          <span :class="['mail-tag', `tag-${tag.color}`]">{{ tag.name }}</span><UIcon name="i-lucide-plus" />
        </button>
      </section>
      <NuxtLink to="/settings/tags" class="tag-menu-settings">Manage tags &amp; mirroring</NuxtLink>
    </template>
  </UDrawer>
</template>

<style>
.tag-sheet {
  max-height: 85dvh;
  padding-bottom: env(safe-area-inset-bottom);
}

.tag-sheet-body {
  display: grid;
  gap: 16px;
  overflow-y: auto;
}

.tag-sheet-section {
  display: grid;
  gap: 4px;
}

.tag-sheet-row {
  display: flex;
  gap: 8px;
  align-items: center;
  min-height: 48px;
}

.tag-sheet-row > .mail-tag {
  max-width: none;
  margin-right: auto;
}

.tag-sheet-score {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.tag-sheet-add {
  width: 100%;
  padding-inline: 4px;
  color: var(--muted);
  text-align: left;
  cursor: pointer;
  border-radius: var(--radius-row);
}

.tag-sheet-add:hover {
  background: var(--hover);
}
</style>
