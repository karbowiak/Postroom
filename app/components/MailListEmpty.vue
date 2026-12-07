<script setup lang="ts">
/**
 * What an empty mail list says. Inbox zero is the end of a task, so it gets a calm moment of its
 * own; the other cases name the reason and the next step (docs/design.md: Tolerance and errors).
 */
export type MailListEmptyKind = 'inbox-zero' | 'search' | 'filter' | 'tag' | 'folder'

defineProps<{ kind: MailListEmptyKind }>()
const emit = defineEmits<{ showAll: [] }>()
</script>

<template>
  <div v-if="kind === 'inbox-zero'" class="pane-empty inbox-zero" role="status">
    <span class="inbox-zero-mark" aria-hidden="true"><UIcon mode="svg" name="i-lucide-check" /></span>
    <h2>You're all caught up</h2>
    <p class="muted">Nothing is waiting in your inbox. New mail appears here as it arrives.</p>
  </div>
  <div v-else class="pane-empty">
    <UIcon
      mode="svg"
      :name="
        kind === 'search' ? 'i-lucide-search-x' : kind === 'folder' ? 'i-lucide-inbox' : 'i-lucide-filter-x'
      "
    />
    <h2>
      {{
        kind === 'search'
          ? 'No matches found'
          : kind === 'filter'
            ? 'Nothing matches this filter'
            : kind === 'tag'
              ? 'No mail with this tag here'
              : 'This folder is empty'
      }}
    </h2>
    <p class="muted">
      {{
        kind === 'search'
          ? 'Try fewer words or another search mode.'
          : kind === 'folder'
            ? 'Mail you move or file here appears in this list.'
            : 'The rest of this folder is one tap away.'
      }}
    </p>
    <UButton v-if="kind === 'filter'" variant="soft" icon="i-lucide-list" @click="emit('showAll')">
      Show all mail
    </UButton>
  </div>
</template>

<style>
/* An accent tile with a check that settles into place. */
.inbox-zero-mark {
  display: grid;
  place-items: center;
  width: 72px;
  height: 72px;
  color: var(--on-accent);
  background: var(--grad, var(--accent-fill));
  border-radius: 50%;
  box-shadow: 0 12px 32px -12px var(--glow);
  animation: inbox-zero-in var(--duration-slow) var(--ease-out) both;
}

.inbox-zero-mark .iconify {
  width: 32px;
  height: 32px;
}

.inbox-zero h2 {
  font-size: var(--text-title);
  font-weight: 650;
  color: var(--ui-text-highlighted);
}

.inbox-zero p {
  max-width: 28ch;
}

@keyframes inbox-zero-in {
  from {
    opacity: 0;
    transform: scale(0.8);
  }
}
</style>
