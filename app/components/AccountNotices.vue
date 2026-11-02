<script setup lang="ts">
/** One-line nudges for accounts that are not fully set up: no password yet, or no mailbox yet. */
const props = defineProps<{ view: string }>()
const { data: session } = useNuxtData<{ user?: { hasPassword?: boolean; mailConnected?: boolean } }>(
  'auth-session',
)
const dismissed = ref(false)
onMounted(() => {
  try {
    dismissed.value = sessionStorage.getItem('postroom:password-notice') === 'dismissed'
  } catch {
    /* Storage can be unavailable; the notice simply shows again. */
  }
})
function dismiss() {
  dismissed.value = true
  try {
    sessionStorage.setItem('postroom:password-notice', 'dismissed')
  } catch {
    /* See above. */
  }
}
const notice = computed(() => {
  const user = session.value?.user
  if (!user || props.view === 'settings') return null
  if (user.mailConnected === false) {
    return {
      icon: 'i-lucide-plug',
      text: 'Connect your mailbox to start indexing your mail.',
      action: 'Connect mailbox',
      to: '/settings?section=accounts',
      dismissible: false,
    }
  }
  if (user.hasPassword === false && !dismissed.value) {
    return {
      icon: 'i-lucide-key-round',
      text: 'Postroom has its own sign-in now. Set a password; signing in with your mailbox then stops.',
      action: 'Set a password',
      to: '/settings?section=security',
      dismissible: true,
    }
  }
  return null
})
</script>

<template>
  <div v-if="notice" class="account-notice" role="status">
    <UIcon :name="notice.icon" />
    <span>{{ notice.text }}</span>
    <UButton :to="notice.to" size="xs" variant="soft">{{ notice.action }}</UButton>
    <UButton
      v-if="notice.dismissible"
      size="xs"
      variant="ghost"
      color="neutral"
      icon="i-lucide-x"
      aria-label="Not now"
      @click="dismiss"
    />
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
