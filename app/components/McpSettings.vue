<script setup lang="ts">
import McpAccessSetting from './McpAccessSetting.vue'
import PostroomModal from './PostroomModal.vue'
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useAccountQuery } from '~/composables/useAccountQuery'
import { useSettingsAction } from '~/composables/useSettingsAction'
import type { OAuthGrant } from '~/types/api'
import { formatFullDateTime } from '~/utils/dates'

const query = useAccountQuery('mcp-oauth-grants', request => request('/api/settings/oauth-grants'), {
  staleTime: 0,
})
const { data, error: loadError } = query
const { busy, error, act } = useSettingsAction(query.refetch)
const selected = ref<OAuthGrant>()
const confirmOpen = ref(false)
await query.refresh()

function confirmRevoke(grant: OAuthGrant) {
  selected.value = grant
  error.value = ''
  confirmOpen.value = true
}

function revoke() {
  const grant = selected.value
  if (!grant) return
  return act(
    'revoke',
    async () => {
      await $fetch(`/api/settings/oauth-grants/${grant.id}`, {
        method: 'DELETE',
      })
      confirmOpen.value = false
    },
    'Could not revoke access. Try again.',
  )
}
</script>

<template>
  <div class="settings-stack">
    <McpAccessSetting />
    <SettingsGroup title="Connected apps">
      <SettingsRow
        v-if="loadError"
        title="Connected apps could not be loaded"
        description="Try again to see which apps have access."
      >
        <UButton color="neutral" variant="ghost" class="app-action" @click="query.refetch()"
          >Try again</UButton
        >
      </SettingsRow>
      <SettingsRow
        v-else-if="data && !data.grants.length"
        title="No connected apps"
        description="Connect an MCP client with OAuth to see it here."
      >
        <UButton color="neutral" variant="ghost" class="app-action" to="/connect">Setup guide</UButton>
      </SettingsRow>
      <SettingsRow v-for="grant in data?.grants" :key="grant.id" class="connected-app" :title="grant.name">
        <template #description>
          <span>{{ grant.redirectHost || 'Redirect host unknown' }}</span>
          <span>{{ grant.scopes.join(', ') }}</span>
          <span v-if="grant.createdAt !== null">
            Connected
            <time :datetime="new Date(grant.createdAt).toISOString()">{{
              formatFullDateTime(new Date(grant.createdAt).toISOString())
            }}</time>
          </span>
          <span v-else>Connection date unknown</span>
          <span v-if="grant.lastUsedAt !== null">
            Last used
            <time :datetime="new Date(grant.lastUsedAt).toISOString()">{{
              formatFullDateTime(new Date(grant.lastUsedAt).toISOString())
            }}</time>
          </span>
          <span v-else>No recorded use</span>
          <span>
            Expires
            <time :datetime="new Date(grant.expiresAt).toISOString()">{{
              formatFullDateTime(new Date(grant.expiresAt).toISOString())
            }}</time>
          </span>
        </template>
        <UButton
          color="neutral"
          variant="ghost"
          class="app-action"
          :aria-label="`Revoke access for ${grant.name}`"
          :disabled="!!busy"
          @click="confirmRevoke(grant)"
        >
          Revoke
        </UButton>
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup class="setting-group-padded" title="Personal token">
      <PersonalToken />
    </SettingsGroup>
    <p v-if="data?.grants.length" class="settings-note muted">
      The endpoint, the ChatGPT setup steps and the list of tools are on the
      <NuxtLink to="/connect">MCP</NuxtLink> page.
    </p>
    <PostroomModal
      v-model:open="confirmOpen"
      title="Revoke app access?"
      :description="`${selected?.name} will lose access. To connect again, approve a new connection in the app.`"
      :dismissible="!busy"
      :close="false"
    >
      <template v-if="error" #body><UAlert color="error" :description="error" /></template>
      <template #footer>
        <div class="dialog-actions">
          <UButton
            color="neutral"
            variant="ghost"
            class="app-action"
            :disabled="!!busy"
            @click="confirmOpen = false"
          >
            Cancel
          </UButton>
          <div class="dialog-actions-spacer" />
          <UButton color="error" class="app-action" :loading="!!busy" @click="revoke">Revoke access</UButton>
        </div>
      </template>
    </PostroomModal>
  </div>
</template>

<style scoped>
.connected-app :deep(.setting-copy) {
  flex-basis: 200px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.app-action {
  min-height: var(--touch-target);
}
</style>
