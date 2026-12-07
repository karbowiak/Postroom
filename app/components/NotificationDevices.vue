<script setup lang="ts">
import { ref, watch } from 'vue'
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useAccountQuery } from '~/composables/useAccountQuery'
import { useNow } from '~/composables/useNow'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { relativeTime } from '~/utils/time'
import type { NotificationDevice } from '~/types/api'

/** The notification registration of the device the page runs on, once the device has been checked. */
const props = defineProps<{ currentId?: string | null }>()
const icons: Record<NotificationDevice['kind'], string> = {
  android: 'i-lucide-smartphone',
  browser: 'i-lucide-globe',
  desktop: 'i-lucide-monitor',
}
const devicesQuery = useAccountQuery(
  'notification-devices',
  request => request<NotificationDevice[]>('/api/settings/notifications/devices'),
  { staleTime: 0 },
)
const devices = devicesQuery.data
const clock = useNow()
// A test or a removal reports in the row it came from.
const result = ref<{ id: string; message: string; failed: boolean } | null>(null)
const confirming = ref('')
const { busy, act } = useSettingsAction(devicesQuery.refetch, {
  onError: message => {
    if (result.value) result.value = { ...result.value, message, failed: true }
  },
})
await devicesQuery.refresh()
// Turning this device on or off changes the list.
watch(
  () => props.currentId,
  () => void devicesQuery.refetch(),
)

const isCurrent = (device: NotificationDevice) => device.current || device.id === props.currentId
function details(device: NotificationDevice) {
  return [
    device.routeLabel,
    device.lastUsedAt ? `last alert ${relativeTime(device.lastUsedAt, clock.value)}` : 'no alerts yet',
    `added ${relativeTime(device.createdAt, clock.value)}`,
    device.preview && 'previews on',
    device.alwaysNotify && 'alerts while in use',
  ]
    .filter(Boolean)
    .join(' · ')
}
const sendTest = ({ id, route }: NotificationDevice) => {
  result.value = { id, message: '', failed: false }
  return act(
    `test:${id}`,
    async () => {
      await $fetch('/api/settings/notifications/test', { method: 'POST', body: { id } })
      const message =
        route === 'desktop'
          ? 'Test queued. Check that the desktop app is running.'
          : 'Test sent. Check that device.'
      result.value = { id, message, failed: false }
    },
    'The test could not be sent. Try again.',
  )
}
const remove = (id: string) => {
  result.value = { id, message: '', failed: false }
  return act(
    `remove:${id}`,
    async () => {
      await $fetch('/api/settings/notifications', { method: 'DELETE', body: { id } })
      confirming.value = ''
    },
    'The device could not be removed. Try again.',
  )
}
</script>

<template>
  <SettingsGroup title="Devices">
    <p class="muted">Every device that gets your mail notifications.</p>
    <div v-if="!devices?.length" class="notification-devices-empty">
      <UIcon name="i-lucide-bell-off" />
      <span>No device gets notifications yet. Open Postroom on your phone or desktop and enable them.</span>
    </div>
    <SettingsRow v-for="device in devices" :key="device.id" class="notification-device">
      <template #title>
        <span class="notification-device-name">
          <UIcon :name="icons[device.kind]" />
          {{ device.name }}
          <UBadge v-if="isCurrent(device)" size="sm" variant="subtle">This device</UBadge>
        </span>
      </template>
      <template #description>
        <span>{{ details(device) }}</span>
        <span v-if="device.error" class="notification-device-error"
          ><UIcon name="i-lucide-triangle-alert" />Last delivery failed: {{ device.error }}</span
        >
        <span
          v-if="result?.id === device.id && result.message"
          :class="{ 'notification-device-error': result.failed }"
          role="status"
          >{{ result.message }}</span
        >
      </template>
      <div v-if="confirming === device.id" class="notification-device-actions">
        <span class="muted">Remove this device?</span>
        <UButton size="sm" color="error" :loading="busy === `remove:${device.id}`" @click="remove(device.id)"
          >Remove</UButton
        >
        <UButton size="sm" variant="ghost" color="neutral" @click="confirming = ''">Cancel</UButton>
      </div>
      <div v-else class="notification-device-actions">
        <UButton
          size="sm"
          variant="ghost"
          color="neutral"
          icon="i-lucide-bell-ring"
          :loading="busy === `test:${device.id}`"
          :disabled="!!busy"
          @click="sendTest(device)"
          >Send test</UButton
        >
        <UButton
          v-if="!isCurrent(device)"
          size="sm"
          variant="ghost"
          color="neutral"
          icon="i-lucide-trash-2"
          :disabled="!!busy"
          @click="confirming = device.id"
          >Remove</UButton
        >
      </div>
    </SettingsRow>
  </SettingsGroup>
</template>

<style scoped>
.notification-device-name {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.notification-device-name > .iconify {
  flex-shrink: 0;
  color: var(--muted);
}

.notification-device-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.notification-device-actions > span {
  font-size: var(--text-small);
}

.notification-device-actions > button {
  min-height: var(--touch-target);
}

/* A failed delivery stays quiet: a warning icon and the reason in the row's own tone. */
.notification-device .notification-device-error {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  color: var(--ui-text-toned);
}

.notification-device-error > .iconify {
  flex-shrink: 0;
  color: var(--ui-warning);
}

.notification-devices-empty {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 14px 0;
  font-size: var(--text-small);
  color: var(--muted);
}

.notification-devices-empty > .iconify {
  flex-shrink: 0;
}
</style>
