<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import { useAccountQuery } from '../composables/useAccountQuery'
import { useNow } from '~/composables/useNow'
import { formatDateTime } from '~/utils/dates'
import { relativeTime } from '~/utils/time'
import type { AuditEntry } from '~/types/api'
const auditQuery = useAccountQuery('admin-audit', request => request<AuditEntry[]>('/api/admin/audit'), {
  staleTime: 0,
})
const audit = auditQuery.data
const auditLabels: Record<AuditEntry['action'], string> = {
  'user.role': 'changed the role of',
  'user.disable': 'disabled',
  'user.enable': 'enabled',
  'user.delete': 'deleted',
  'user.reset-link': 'created a password reset link for',
  'invite.create': 'created an invite',
  'invite.revoke': 'revoked an invite',
  'signup.change': 'changed sign-up',
  'account.email': 'changed their sign-in email',
  'account.password-reset': 'reset their password',
  'oauth.revoke': 'revoked MCP access',
  'token.revoke': 'revoked a personal MCP token',
}
const showAllAudit = ref(false)

const now = useNow()
const date = (value: number) => formatDateTime(value)
</script>

<template>
  <div class="settings-stack admin-settings">
    <SettingsGroup title="Audit log">
      <p class="settings-note muted">Changes to users, invites, sign-up and MCP access, newest first.</p>
      <ol v-if="audit?.length" class="admin-audit">
        <li v-for="entry in showAllAudit ? audit : audit.slice(0, 8)" :key="entry.id">
          <span
            ><strong>{{ entry.actor_email || 'A deleted account' }}</strong>
            {{ auditLabels[entry.action] || entry.action }}
            <strong v-if="entry.target_email && !entry.action.startsWith('account.')">{{
              entry.target_email
            }}</strong><span v-if="entry.detail" class="muted"> · {{ entry.detail }}</span></span
          >
          <time :datetime="new Date(entry.created_at).toISOString()" :title="date(entry.created_at)">{{
            relativeTime(entry.created_at, now)
          }}</time>
        </li>
      </ol>
      <p v-else class="settings-note muted">Nothing recorded yet.</p>
      <UButton
        v-if="(audit?.length || 0) > 8"
        variant="link"
        color="neutral"
        size="sm"
        @click="showAllAudit = !showAllAudit"
        >{{ showAllAudit ? 'Show fewer' : `Show all ${audit!.length}` }}</UButton
      >
    </SettingsGroup>
  </div>
</template>

<style scoped>
.admin-audit {
  display: grid;
  padding: 0;
  margin: 8px 0;
  font-size: var(--text-small);
  list-style: none;
}

.admin-audit li {
  display: flex;
  gap: 12px;
  align-items: baseline;
  justify-content: space-between;
  padding-block: 8px;
  border-top: 1px solid var(--line);
}

.admin-audit li:first-child {
  border-top: 0;
}

.admin-audit time {
  flex-shrink: 0;
  font-size: var(--text-meta);
  color: var(--muted);
}
</style>
