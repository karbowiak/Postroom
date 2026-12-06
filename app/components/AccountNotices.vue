<script setup lang="ts">
defineProps<{ view: string }>()
const { data: session } = useNuxtData<{ user?: { mailConnected: boolean } }>('auth-session')
</script>

<template>
  <div
    v-if="view !== 'settings' && session?.user?.mailConnected === false"
    class="account-notice"
    role="status"
  >
    <UIcon name="i-lucide-plug" />
    <span>Connect your mailbox to start indexing your mail.</span>
    <UButton to="/settings/accounts" size="xs" variant="soft">Connect mailbox</UButton>
  </div>
</template>

<style scoped>
.account-notice {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 10px;
  align-items: center;
  padding: 8px 18px;
  font-size: 13px;
  background: color-mix(in oklab, var(--accent) 12%, transparent);
  border-bottom: 1px solid color-mix(in oklab, var(--accent) 30%, transparent);
}

.account-notice > .iconify {
  flex-shrink: 0;
  color: var(--accent);
}

.account-notice > span {
  flex: 1 1 240px;
}
</style>
