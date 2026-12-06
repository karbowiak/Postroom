<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useAccountQuery } from '../composables/useAccountQuery'
import { useNow } from '~/composables/useNow'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { relativeTime } from '~/utils/time'
import { describeUserAgent } from '~/utils/user-agent'
import type { AccountProfile } from '~/types/api'

const emit = defineEmits<{ signOut: [] }>()
const profileQuery = useAccountQuery('account', request => request<AccountProfile>('/api/account'), {
  staleTime: 0,
})
const profile = profileQuery.data
// Sessions
type Session = {
  id: string
  current: boolean
  userAgent: string
  createdAt: number | null
  lastSeenAt: number | null
  expiresAt: number
  remembered: boolean
}
const sessionsQuery = useAccountQuery(
  'account-sessions',
  request => request<Session[]>('/api/account/sessions'),
  { staleTime: 0 },
)
const sessions = sessionsQuery.data
const clock = useNow()
const toast = useToast()
const { busy, error, act } = useSettingsAction(sessionsQuery.refetch)
await Promise.all([profileQuery.refresh(), sessionsQuery.refresh()])

const endSession = (id: string) =>
  act(
    `session:${id}`,
    async () => {
      await $fetch(`/api/account/sessions/${id}`, { method: 'DELETE' })
    },
    'Could not sign out that session.',
  )
const endOthers = () =>
  act(
    'sessions',
    async () => {
      const { ended } = await $fetch<{ ended: number }>('/api/account/sessions/others', { method: 'POST' })
      toast.add({ title: ended === 1 ? 'Signed out 1 other session' : `Signed out ${ended} other sessions` })
    },
    'Could not sign out the other sessions.',
  )
</script>

<template>
  <div class="settings-stack account-settings">
    <UAlert v-if="error" color="error" variant="soft" :description="error" />

    <SettingsGroup title="Signed-in browsers">
      <ul class="session-list">
        <li v-for="item in sessions" :key="item.id">
          <UIcon :name="describeUserAgent(item.userAgent).icon" />
          <div class="passkey-copy">
            <strong
              >{{ describeUserAgent(item.userAgent).label
              }}<UBadge v-if="item.current" size="sm" variant="subtle" class="session-current"
                >This browser</UBadge
              ></strong
            >
            <span
              ><template v-if="item.lastSeenAt">Active {{ relativeTime(item.lastSeenAt, clock) }}</template
              ><template v-else>Activity not recorded</template
              ><template v-if="item.createdAt">
                · signed in {{ relativeTime(item.createdAt, clock) }}</template
              >
              · {{ item.remembered ? 'remembered' : 'expires' }}
              {{ relativeTime(item.expiresAt, clock) }}</span
            >
          </div>
          <UButton
            v-if="!item.current"
            size="sm"
            variant="ghost"
            color="neutral"
            :loading="busy === `session:${item.id}`"
            @click="endSession(item.id)"
            >Sign out</UButton
          >
        </li>
      </ul>
      <UButton
        v-if="(sessions?.length || 0) > 1"
        variant="soft"
        color="neutral"
        icon="i-lucide-log-out"
        :loading="busy === 'sessions'"
        @click="endOthers"
        >Sign out everywhere else</UButton
      >
    </SettingsGroup>
    <SettingsGroup title="This browser">
      <SettingsRow :title="profile?.email" description="Signed in to Postroom on this browser.">
        <UButton variant="soft" color="neutral" icon="i-lucide-log-out" @click="emit('signOut')"
          >Sign out</UButton
        >
      </SettingsRow>
    </SettingsGroup>
  </div>
</template>

<style scoped>
.session-list {
  display: grid;
  padding: 0;
  margin: 8px 0 12px;
  list-style: none;
}

.session-list li {
  display: flex;
  gap: 10px;
  align-items: center;
  min-height: 52px;
  border-top: 1px solid var(--line);
}

.session-list li:first-child {
  border-top: 0;
}

.session-list > li > .iconify {
  flex-shrink: 0;
  color: var(--muted);
}

.session-current {
  margin-left: 8px;
}

.passkey-copy {
  display: grid;
  flex: 1;
  min-width: 0;
}

.passkey-copy span {
  font-size: 12px;
  color: var(--muted);
}
</style>
