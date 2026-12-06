<script setup lang="ts">
import SettingsGroup from './SettingsGroup.vue'
import { useAccountQuery } from '../composables/useAccountQuery'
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

// Profile
const name = ref('')
watch(profile, value => (name.value = value?.name || ''), { immediate: true })
const saveName = () =>
  act(
    'name',
    async () => {
      await $fetch('/api/account', { method: 'PATCH', body: { name: name.value } })
      toast.add({ title: 'Name saved' })
    },
    'Could not save your name.',
  )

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

    <SettingsGroup class="setting-group-padded" form title="Profile">
      <dl class="setting-facts">
        <dt>Email</dt>
        <dd>
          {{ profile?.email }}
          <UButton
            v-if="profile && !emailChange.open"
            size="xs"
            variant="link"
            color="neutral"
            @click="Object.assign(emailChange, { open: true, email: profile.email, password: '' })"
            >Change</UButton
          >
        </dd>
        <dt>Role</dt>
        <dd>
          <UBadge :color="profile?.role === 'admin' ? 'primary' : 'neutral'" variant="subtle">{{
            profile?.role === 'admin' ? 'Administrator' : 'Member'
          }}</UBadge>
        </dd>
      </dl>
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
      <form class="account-inline" @submit.prevent="saveName">
        <UFormField label="Name" class="grow"
          ><UInput v-model="name" maxlength="120" autocomplete="name" class="w-full"
        /></UFormField>
        <UButton type="submit" variant="soft" :loading="busy === 'name'" :disabled="name === profile?.name"
          >Save</UButton
        >
      </form>
    </SettingsGroup>
  </div>
</template>

<style scoped>
.account-inline {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-end;
}

.grow {
  flex: 1 1 200px;
}

.account-email {
  margin-bottom: 12px;
}
</style>
