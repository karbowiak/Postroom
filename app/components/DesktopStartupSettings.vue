<script setup lang="ts">
import { onMounted, ref } from 'vue'
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useNative } from '~/composables/useNative'
import { useSettingsAction } from '~/composables/useSettingsAction'

const native = useNative()
/** Unknown until the desktop app answers; desktop apps that cannot answer keep the group hidden. */
const enabled = ref<boolean>()
const { busy, error, act } = useSettingsAction()

// The login item lives in the desktop app, not on the server, so it can only be read in the app.
onMounted(async () => {
  try {
    enabled.value = await native.startAtLogin?.get()
  } catch {
    enabled.value = undefined
  }
})

function change(value: boolean) {
  void act(
    'start-at-login',
    async () => {
      enabled.value = await native.startAtLogin!.set(value)
    },
    'Could not change the login item. Try the tray menu instead.',
  )
}
</script>

<template>
  <SettingsGroup v-if="native.startAtLogin && enabled !== undefined" title="Desktop app">
    <SettingsRow
      title="Start at login"
      description="Postroom opens in the background when you sign in, with only its tray icon, so desktop alerts arrive straight away."
      :error="error"
    >
      <USwitch
        :model-value="enabled"
        :loading="busy === 'start-at-login'"
        aria-label="Start at login"
        @update:model-value="change"
      />
    </SettingsRow>
  </SettingsGroup>
</template>
