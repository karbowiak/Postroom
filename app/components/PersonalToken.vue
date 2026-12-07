<script setup lang="ts">
import PostroomModal from './PostroomModal.vue'
import SettingsRow from './SettingsRow.vue'
import { useAccountQuery } from '~/composables/useAccountQuery'
import { useClipboardCopy } from '~/composables/useClipboardCopy'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { formatFullDateTime } from '~/utils/dates'

const query = useAccountQuery('mcp-personal-token', request => request('/api/settings/token'), {
  staleTime: 0,
})
const { data, error: loadError } = query
const personalToken = computed(() => data.value?.personalToken)
const { busy, error, act } = useSettingsAction(query.refetch)
const token = ref('')
const copied = ref(false)
const copyError = ref('')
const confirmOpen = ref(false)
const permissions = reactive({ write: false, send: false, calendarWrite: false, contactsWrite: false })
await query.refresh()

function generate() {
  return act(
    'generate',
    async () => {
      const result = await $fetch('/api/settings/token', { method: 'POST', body: permissions })
      copied.value = false
      copyError.value = ''
      token.value = result.token
    },
    'Could not create an access token. Try again.',
  )
}

function confirmRevoke() {
  error.value = ''
  confirmOpen.value = true
}

function revoke() {
  return act(
    'revoke',
    async () => {
      await $fetch('/api/settings/token', { method: 'DELETE' })
      token.value = ''
      copyError.value = ''
      confirmOpen.value = false
    },
    'Could not revoke the personal token. Try again.',
  )
}

const copyText = useClipboardCopy()
async function copy() {
  copyError.value = ''
  copied.value = await copyText(token.value, {
    onFailure: () => {
      copyError.value = 'Select and copy the token from the field.'
    },
  })
}
</script>

<template>
  <div class="personal-token-rows">
    <SettingsRow
      v-if="loadError"
      title="Token status could not be loaded"
      description="Try again to see if you have a personal token."
    >
      <UButton color="neutral" variant="ghost" class="token-action" @click="query.refetch()"
        >Try again</UButton
      >
    </SettingsRow>
    <SettingsRow v-else-if="personalToken" title="Personal token active" class="personal-token-status">
      <template #description>
        <span>{{ personalToken.scopes.join(', ') }}</span>
        <span>
          Created
          <time :datetime="new Date(personalToken.createdAt).toISOString()">{{
            formatFullDateTime(new Date(personalToken.createdAt).toISOString())
          }}</time>
        </span>
        <span v-if="personalToken.lastUsedAt !== null">
          Last used
          <time :datetime="new Date(personalToken.lastUsedAt).toISOString()">{{
            formatFullDateTime(new Date(personalToken.lastUsedAt).toISOString())
          }}</time>
        </span>
        <span v-else>No recorded use</span>
      </template>
      <UButton
        color="neutral"
        variant="ghost"
        class="token-action"
        aria-label="Revoke personal token"
        :disabled="!!busy"
        @click="confirmRevoke"
      >
        Revoke
      </UButton>
    </SettingsRow>
    <SettingsRow
      v-else-if="data"
      title="No personal token"
      description="Create a token below to connect a client that uses a Bearer credential."
    />

    <form v-if="data && !loadError" @submit.prevent="generate">
      <SettingsRow
        title="Token permissions"
        description="A token can read your mail, calendars and contacts. Choose any additional permissions."
        stacked
      >
        <UCheckbox
          v-model="permissions.write"
          label="Allow mail changes"
          description="Read state, flags, labels, moving mail and drafts."
        />
        <UCheckbox
          v-model="permissions.send"
          label="Allow sending mail"
          description="Includes mail changes. Your MCP client controls per-action confirmation."
        />
        <UCheckbox
          v-model="permissions.calendarWrite"
          label="Allow calendar changes"
          description="Events, recurrence, tasks, attendee invitations, calendar management and sharing."
        />
        <UCheckbox
          v-model="permissions.contactsWrite"
          label="Allow contact changes"
          description="Contacts, reviewed merges, groups, address books and sharing."
        />
      </SettingsRow>
      <div class="token-form-actions">
        <UButton
          type="submit"
          variant="soft"
          class="token-action"
          :loading="busy === 'generate'"
          :disabled="!!busy"
        >
          {{ personalToken ? 'Replace token' : 'Create token' }}
        </UButton>
        <p v-if="personalToken" class="muted token-replace-note">
          Replacing the token ends access for clients using it.
        </p>
      </div>
    </form>

    <div v-if="token" class="token-form-actions token-copy-actions">
      <UFormField
        label="Copy this token now"
        help="It is shown only once. Store it in your MCP client's secret configuration."
      >
        <UInput :model-value="token" readonly class="w-full" />
      </UFormField>
      <UButton icon="i-lucide-copy" variant="ghost" class="token-action" @click="copy">{{
        copied ? 'Copied' : 'Copy token'
      }}</UButton>
    </div>
    <UAlert v-if="copyError || (error && !confirmOpen)" color="error" :description="copyError || error" />

    <PostroomModal
      v-model:open="confirmOpen"
      title="Revoke personal token?"
      description="Every client using this token will lose access. Create a new token to connect those clients again."
      :dismissible="!busy"
      :close="false"
    >
      <template v-if="error" #body><UAlert color="error" :description="error" /></template>
      <template #footer>
        <div class="dialog-actions">
          <UButton
            color="neutral"
            variant="ghost"
            class="token-action"
            :disabled="!!busy"
            @click="confirmOpen = false"
          >
            Cancel
          </UButton>
          <div class="dialog-actions-spacer" />
          <UButton color="error" class="token-action" :loading="busy === 'revoke'" @click="revoke"
            >Revoke token</UButton
          >
        </div>
      </template>
    </PostroomModal>
  </div>
</template>

<style scoped>
.personal-token-status :deep(.setting-copy) {
  flex-basis: 200px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.token-form-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
  margin-bottom: 8px;
}

.token-copy-actions {
  margin-top: 16px;
}

.token-form-actions > :first-child {
  min-width: 0;
}

.token-replace-note {
  font-size: var(--text-small);
}

.token-action {
  min-height: var(--touch-target);
}
</style>
