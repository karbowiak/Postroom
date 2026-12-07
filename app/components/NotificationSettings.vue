<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import NotificationDevices from './NotificationDevices.vue'
import type { AuthSession } from '~/types/api'
const { data: session } = useNuxtData<AuthSession>('auth-session')
const {
  state,
  description,
  routeDescription,
  alternateRoute,
  routeNames,
  initialize,
  enable,
  disable,
  save,
  test,
} = useNotifications(session.value?.user?.accountId || '')
onMounted(() => {
  if (!state.value.ready) void initialize()
})
</script>

<template>
  <div class="settings-stack">
    <SettingsGroup form title="Notifications">
      <p class="muted">
        Get notified when unread mail arrives in your Inbox. The desktop app can deliver alerts from the tray.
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
          :description="description"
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
        <SettingsRow title="Notification route" :description="routeDescription">
          <UButton
            v-if="alternateRoute"
            variant="soft"
            color="neutral"
            :disabled="state.busy"
            @click="enable(alternateRoute)"
            >Switch to {{ routeNames[alternateRoute] }}</UButton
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
          description="By default, alerts stay quiet while Postroom is visible and focused on this device."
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
    <NotificationDevices :current-id="state.id" />
  </div>
</template>
