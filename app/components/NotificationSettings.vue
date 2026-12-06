<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import type { AuthSession } from '~/types/api'
const { data: session } = useNuxtData<AuthSession>('auth-session')
const { state, initialize, enable, disable, save, test } = useNotifications(
  session.value?.user?.accountId || '',
)
const alternateRoute = computed(() => {
  if (state.value.nativeTransport === 'unifiedpush' && state.value.fcm) return 'fcm'
  if (state.value.nativeTransport === 'fcm' && state.value.unifiedPush) return 'unifiedpush'
  return null
})
onMounted(() => {
  if (!state.value.ready) void initialize()
})
</script>

<template>
  <div class="settings-stack">
    <SettingsGroup form title="Notifications">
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
              ? 'Checking this device…'
              : state.enabled && state.permission === 'granted'
                ? 'Notifications enabled'
                : 'Notifications off'
          "
          :description="
            state.android
              ? state.permission === 'denied'
                ? 'Allow notifications in Android settings. Signing out disables notifications.'
                : 'Applies to this Android device. Signing out disables notifications.'
              : state.permission === 'denied'
                ? 'Blocked in your browser’s site settings. Allow notifications there to enable them.'
                : 'Applies to this browser. Signing out disables its notifications.'
          "
        >
          <UButton v-if="state.enabled" variant="soft" color="neutral" :loading="state.busy" @click="disable"
            >Disable notifications</UButton
          >
          <UButton
            v-else
            :loading="state.busy"
            :disabled="!state.ready"
            icon="i-lucide-bell"
            @click="enable()"
            >Enable notifications</UButton
          >
        </SettingsRow>
        <SettingsRow
          v-if="state.android"
          title="Notification route"
          :description="
            state.nativeTransport === 'unifiedpush'
              ? 'UnifiedPush'
              : state.nativeTransport === 'fcm'
                ? 'Firebase Cloud Messaging'
                : !state.unifiedPush && !state.fcm
                  ? 'Install and open a UnifiedPush distributor such as ntfy, then enable notifications.'
                  : state.unifiedPush
                    ? 'Postroom will use UnifiedPush through your distributor.'
                    : 'Postroom will use Firebase Cloud Messaging on this device.'
          "
        >
          <UButton
            v-if="alternateRoute"
            variant="soft"
            color="neutral"
            :disabled="state.busy"
            @click="enable(alternateRoute)"
            >{{ alternateRoute === 'fcm' ? 'Switch to Firebase' : 'Switch to UnifiedPush' }}</UButton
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
          :description="
            state.android
              ? 'By default, alerts stay quiet while Postroom is open on this device.'
              : 'By default, alerts stay quiet while a Postroom tab in this browser is visible and focused.'
          "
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
      <p class="settings-note muted">
        Mail keeps syncing on the server while you’re away. Background tabs pause routine refreshes and catch
        up when you return. Existing mail, read-state changes and reindexing don’t trigger alerts.
      </p>
    </SettingsGroup>
  </div>
</template>
