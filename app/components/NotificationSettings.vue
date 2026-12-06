<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import type { AuthSession } from '~/types/api'
const { data: session } = useNuxtData<AuthSession>('auth-session')
const { state, initialize, enable, disable, save, test } = useNotifications(
  session.value?.user?.accountId || '',
)
onMounted(() => {
  if (!state.value.ready) void initialize()
})
</script>

<template>
  <div class="settings-stack">
    <SettingsGroup form title="This browser">
      <p class="muted">
        Get notified when unread mail arrives in your Inbox, even when Postroom is closed. Other folders stay
        quiet.
      </p>
      <!-- Until this browser is checked, the form renders disabled in place so nothing jumps. -->
      <template v-if="state.ready && !state.supported">
        <UAlert
          color="neutral"
          title="Push notifications aren’t available here"
          description="Use a browser with notification support over HTTPS or localhost. On iPhone and iPad, add Postroom to your Home Screen, open it there, then enable notifications."
        />
      </template>
      <template v-else>
        <SettingsRow
          :title="
            !state.ready
              ? 'Checking this browser…'
              : state.enabled && state.permission === 'granted'
                ? 'Notifications enabled'
                : 'Notifications off'
          "
          :description="
            state.permission === 'denied'
              ? 'Blocked in your browser’s site settings. Allow notifications there to enable them.'
              : 'Applies to this browser. Signing out disables its notifications.'
          "
        >
          <UButton v-if="state.enabled" variant="soft" color="neutral" :loading="state.busy" @click="disable"
            >Disable notifications</UButton
          >
          <UButton v-else :loading="state.busy" :disabled="!state.ready" icon="i-lucide-bell" @click="enable"
            >Enable notifications</UButton
          >
        </SettingsRow>
        <USwitch
          :model-value="state.preview"
          :disabled="!state.enabled || state.busy"
          label="Show sender and message preview"
          description="Notification previews may appear on your lock screen. Off by default."
          @update:model-value="value => save(value, state.alwaysNotify)"
        />
        <USwitch
          :model-value="state.alwaysNotify"
          :disabled="!state.enabled || state.busy"
          label="Notify while I’m using Postroom"
          description="By default, alerts stay quiet while a Postroom tab in this browser is visible and focused."
          @update:model-value="value => save(state.preview, value)"
        />
        <div>
          <UButton
            variant="soft"
            color="neutral"
            icon="i-lucide-bell-ring"
            :disabled="!state.enabled || state.permission !== 'granted'"
            :loading="state.busy"
            @click="test"
            >Send test notification</UButton
          >
        </div>
      </template>
      <UAlert
        v-if="state.error"
        color="error"
        title="Notification settings need attention"
        :description="state.error"
      />
      <p v-if="state.notice" role="status" class="muted">{{ state.notice }}</p>
    </SettingsGroup>
    <SettingsGroup title="While you’re away">
      <p class="muted">
        Mail keeps syncing on the server. Background tabs pause routine refreshes and catch up when you
        return. Existing mail, read-state changes and reindexing don’t trigger alerts.
      </p>
    </SettingsGroup>
  </div>
</template>
