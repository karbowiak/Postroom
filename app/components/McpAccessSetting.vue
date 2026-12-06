<script setup lang="ts">
import { useQueryCache } from '@pinia/colada'
import { useAccountId, useAccountQuery } from '~/composables/useAccountQuery'
import { useAutosave } from '~/composables/useAutosave'
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'

const cache = useQueryCache()
const key = [useAccountId(), 'mcp-access']
const query = useAccountQuery('mcp-access', request => request('/api/settings/mcp-access'))
const { data: access, error: loadError } = query
await query.refresh()
const mcpAccess = useAutosave(access, {
  save: async value => {
    const saved = await $fetch('/api/settings/mcp-access', { method: 'PATCH', body: value })
    cache.setQueryData(key, saved)
    return saved
  },
  fallback: 'Could not change MCP access. Try again.',
})
const { draft } = mcpAccess
</script>

<template>
  <SettingsGroup class="mcp-access" title="MCP access" :autosave="mcpAccess">
    <SettingsRow
      title="Allow MCP clients"
      description="Turn off access for all MCP clients. Existing tokens resume when you turn access back on."
    >
      <USwitch
        aria-label="MCP access"
        :model-value="draft.enabled"
        :disabled="!access"
        @update:model-value="value => mcpAccess.change({ enabled: value })"
      />
    </SettingsRow>
    <UAlert v-if="loadError" color="error" description="MCP access could not be loaded." />
  </SettingsGroup>
</template>
