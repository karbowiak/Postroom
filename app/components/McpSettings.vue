<script setup lang="ts">
import McpAccessSetting from './McpAccessSetting.vue'
import SettingsGroup from './SettingsGroup.vue'
</script>

<template>
  <div class="settings-stack">
    <McpAccessSetting />
    <SettingsGroup class="setting-group-padded" title="Personal token">
      <PersonalToken />
    </SettingsGroup>
    <p class="settings-note muted">
      The endpoint, the ChatGPT setup steps and the list of tools are on the
      <NuxtLink to="/connect">MCP</NuxtLink> page.
    </p>
  </div>
</template>
