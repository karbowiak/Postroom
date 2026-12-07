<script setup lang="ts">
/** Mail shows the missing mailbox as its own empty state, so the banner appears in the other views. */
defineProps<{ view: string }>()
const { data: session } = useNuxtData<{ user?: { mailConnected: boolean } }>('auth-session')
</script>

<template>
  <div
    v-if="!['settings', 'mail'].includes(view) && session?.user?.mailConnected === false"
    class="account-notice"
    role="status"
  >
    <div class="account-notice-group">
      <span class="account-notice-text"
        ><UIcon name="i-lucide-plug" />Connect your mailbox to start indexing your mail.</span
      >
      <UButton to="/settings/accounts" size="sm" icon="i-lucide-plus">Connect mailbox</UButton>
    </div>
  </div>
</template>

<style scoped>
@layer postroom {
  .account-notice {
    display: flex;
    justify-content: center;
    padding: 8px 18px;
    font-size: var(--text-small);
    background: color-mix(in oklab, var(--accent) 12%, transparent);
    border-bottom: 1px solid color-mix(in oklab, var(--accent) 30%, transparent);
  }

  /* Icon, text and button stay one group: centred, and wrapped together on a phone. */
  .account-notice-group {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 12px;
    align-items: center;
    justify-content: center;
    max-width: 720px;
  }

  .account-notice-text {
    display: inline-flex;
    gap: 8px;
    align-items: center;
  }

  .account-notice-text > .iconify {
    flex-shrink: 0;
    color: var(--accent);
  }
}
</style>
