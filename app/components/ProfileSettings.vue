<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'
import { useAccountQuery } from '../composables/useAccountQuery'
import { useAutosave } from '~/composables/useAutosave'
import { useSettingsAction } from '~/composables/useSettingsAction'
import type { AccountProfile } from '~/types/api'

const profileQuery = useAccountQuery('account', request => request<AccountProfile>('/api/account'), {
  staleTime: 0,
})
const { data: profile, refetch } = profileQuery
// Loaded before rendering, so the server sends the form already filled in.
await profileQuery.refresh()
const toast = useToast()
const { busy, error, act } = useSettingsAction(refetch)

// Profile: the name saves after a pause in typing, or when the field loses focus.
const profileName = useAutosave(
  computed(() => ({ name: profile.value?.name || '' })),
  {
    save: async value => {
      await $fetch('/api/account', { method: 'PATCH', body: value })
      await refetch()
    },
    validate: value => ({ name: value.name.length > 120 ? 'Use at most 120 characters.' : '' }),
    fallback: 'Could not save your name.',
  },
)
const { draft: nameDraft, errors: nameErrors } = profileName

// Email
const emailChange = reactive({ open: false, email: '', password: '' })
const saveEmail = () =>
  act(
    'email',
    async () => {
      await $fetch('/api/account/email', {
        method: 'PUT',
        body: { email: emailChange.email, password: emailChange.password },
      })
      Object.assign(emailChange, { open: false, email: '', password: '' })
      await refreshNuxtData('auth-session')
      toast.add({ title: 'Email changed', description: 'Sign in with the new address from now on.' })
    },
    'Could not change your email.',
  )
</script>

<template>
  <div class="settings-stack account-settings">
    <UAlert v-if="error" color="error" variant="soft" :description="error" />

    <SettingsGroup title="Profile" :autosave="profileName">
      <SettingsRow title="Email" :description="profile?.email">
        <UButton
          v-if="profile && !emailChange.open"
          size="sm"
          variant="soft"
          color="neutral"
          @click="Object.assign(emailChange, { open: true, email: profile.email, password: '' })"
          >Change</UButton
        >
      </SettingsRow>
      <form v-if="emailChange.open" class="settings-form account-email" @submit.prevent="saveEmail">
        <div class="account-inline">
          <UFormField label="New email" class="grow"
            ><UInput v-model="emailChange.email" type="email" autocomplete="email" class="w-full" required
          /></UFormField>
          <UFormField label="Your password" class="grow"
            ><UInput
              v-model="emailChange.password"
              type="password"
              autocomplete="current-password"
              class="w-full"
              required
          /></UFormField>
        </div>
        <p class="settings-note muted">
          This is the email you sign in with. Your mailbox and the address mail is sent from stay the same.
        </p>
        <div class="settings-actions">
          <UButton type="submit" :loading="busy === 'email'">Change email</UButton>
          <UButton variant="ghost" color="neutral" @click="emailChange.open = false">Cancel</UButton>
        </div>
      </form>
      <SettingsRow title="Role" description="Administrators also see Users, Audit log and System.">
        <UBadge :color="profile?.role === 'admin' ? 'primary' : 'neutral'" variant="subtle">{{
          profile?.role === 'admin' ? 'Administrator' : 'Member'
        }}</UBadge>
      </SettingsRow>
      <SettingsRow title="Name" :error="nameErrors.name || undefined">
        <UInput
          :model-value="nameDraft.name"
          maxlength="120"
          autocomplete="name"
          aria-label="Name"
          class="setting-field"
          @update:model-value="value => profileName.edit({ name: String(value) })"
          @blur="profileName.flush()"
          @keydown.enter="profileName.flush()"
        />
      </SettingsRow>
    </SettingsGroup>
  </div>
</template>

<style scoped>
.account-email {
  margin-bottom: 12px;
}
</style>
