<script setup lang="ts">
import { useQueryCache } from '@pinia/colada'
import { useAccountId, useAccountQuery } from '~/composables/useAccountQuery'
import { useSettingsAction } from '~/composables/useSettingsAction'
import { openPgpArmorLimit, type MailPublicKey } from '../../shared/mail-openpgp'
import type { MailOpenPgpKeyList } from '~/types/api'

const cache = useQueryCache()
const userId = useAccountId()
const accounts = useAccountQuery('mail-accounts', request => request('/api/settings/mail/accounts'))
await accounts.refresh()

const choices = computed(() =>
  (accounts.data.value?.accounts || []).map(account => ({
    label: account.label || account.email || account.host,
    value: account.id,
  })),
)
const mailAccountId = ref(choices.value[0]?.value)
const endpoint = computed(() => `/api/settings/mail/accounts/${mailAccountId.value}/openpgp`)
const query = useAccountQuery(
  () => ['mail-public-keys', mailAccountId.value || 0],
  request => request<MailOpenPgpKeyList>(endpoint.value),
  { enabled: () => !!mailAccountId.value },
)
if (mailAccountId.value) await query.refresh()
const { data, error: loadError, asyncStatus } = query
const { act, error, notice, busy } = useSettingsAction(async () => {
  const filter = { key: [userId, 'mail-openpgp'] }
  cache.cancelQueries(filter)
  cache.setQueriesData(filter, () => undefined)
  await query.refetch()
})

const importing = ref(false)
const armor = ref('')
const email = ref('')
const editing = ref('')
const addresses = ref('')
const removing = ref<MailPublicKey | null>(null)
const confirmRemove = computed({
  get: () => !!removing.value,
  set: value => {
    if (!value) removing.value = null
  },
})

function resetForm() {
  importing.value = false
  armor.value = email.value = editing.value = addresses.value = ''
}
watch(mailAccountId, () => {
  resetForm()
  notice.value = error.value = ''
})

async function add() {
  await act(
    'import',
    async () => {
      await $fetch(endpoint.value, {
        method: 'POST',
        body: { armor: armor.value, email: email.value.trim() },
      })
      resetForm()
      return 'Public key imported.'
    },
    'Could not import the public key.',
  )
}

function edit(key: MailPublicKey) {
  resetForm()
  editing.value = key.fingerprint
  addresses.value = key.emails.join('\n')
}

async function save() {
  await act(
    'edit',
    async () => {
      await $fetch(`${endpoint.value}/${editing.value}`, {
        method: 'PUT',
        body: {
          emails: addresses.value
            .split('\n')
            .map(address => address.trim())
            .filter(Boolean),
        },
      })
      resetForm()
      return 'Linked addresses saved.'
    },
    'Could not save the linked addresses.',
  )
}

async function remove() {
  const key = removing.value
  if (!key) return
  removing.value = null
  await act(
    'remove',
    async () => {
      await $fetch(`${endpoint.value}/${key.fingerprint}`, { method: 'DELETE' })
      resetForm()
      return 'Public key removed.'
    },
    'Could not remove the public key.',
  )
}
</script>

<template>
  <SettingsGroup
    title="OpenPGP public keys"
    heading-id="openpgp-keys"
    description="Use a sender’s public key to check signed parts of received mail."
  >
    <SettingsRow v-if="accounts.error.value" description="Could not load your mail accounts." />
    <SettingsRow v-else-if="!choices.length" description="Connect a mail account to import public keys." />
    <template v-else>
      <SettingsRow title="Mail account">
        <USelect v-model="mailAccountId" :items="choices" aria-label="Mail account" :disabled="!!busy" />
      </SettingsRow>
      <SettingsRow v-if="loadError" description="Could not load public keys for this mail account.">
        <UButton color="neutral" variant="soft" @click="query.refetch()">Retry</UButton>
      </SettingsRow>
      <SettingsRow v-else-if="asyncStatus === 'loading' && !data">
        <USkeleton class="h-6 w-full" aria-label="Loading public keys" />
      </SettingsRow>
      <SettingsRow v-else-if="!data?.keys.length" description="No public keys imported." />
      <SettingsRow v-for="key in data?.keys" :key="key.fingerprint" stacked>
        <template #title>
          <span class="break-anywhere">{{ key.emails.join(', ') }}</span>
        </template>
        <template #description>
          <span class="font-mono break-all">{{ key.fingerprint }}</span>
        </template>
        <form v-if="editing === key.fingerprint" class="grid gap-2" @submit.prevent="save">
          <UFormField label="Linked email addresses" description="Enter one address per line.">
            <UTextarea v-model="addresses" :rows="3" required class="w-full" />
          </UFormField>
          <div class="flex flex-wrap gap-2">
            <UButton type="submit" :loading="busy === 'edit'">Save addresses</UButton>
            <UButton color="neutral" variant="ghost" :disabled="!!busy" @click="resetForm">Cancel</UButton>
          </div>
        </form>
        <div v-else class="flex flex-wrap gap-2">
          <UButton color="neutral" variant="soft" :disabled="!!busy" @click="edit(key)"
            >Edit addresses</UButton
          >
          <UButton color="neutral" variant="ghost" :disabled="!!busy" @click="removing = key"
            >Remove key</UButton
          >
        </div>
      </SettingsRow>
      <SettingsRow v-if="data" stacked>
        <form v-if="importing" class="grid gap-2" @submit.prevent="add">
          <UFormField label="Email address to link">
            <UInput v-model="email" type="email" maxlength="254" required />
          </UFormField>
          <UFormField
            label="Armored public key"
            description="Compare the fingerprint with the signer through a channel you already trust."
          >
            <UTextarea
              v-model="armor"
              :maxlength="openPgpArmorLimit"
              :rows="4"
              required
              class="w-full font-mono"
            />
          </UFormField>
          <div class="flex flex-wrap gap-2">
            <UButton type="submit" :loading="busy === 'import'">Import key</UButton>
            <UButton color="neutral" variant="ghost" :disabled="!!busy" @click="resetForm">Cancel</UButton>
          </div>
        </form>
        <div v-else>
          <UButton
            icon="i-lucide-plus"
            color="neutral"
            variant="soft"
            :disabled="!!busy"
            @click="
              () => {
                resetForm()
                importing = true
              }
            "
          >
            Import public key
          </UButton>
        </div>
        <p v-if="error" class="setting-error" role="alert">{{ error }}</p>
        <p v-else-if="notice" role="status">{{ notice }}</p>
      </SettingsRow>
    </template>
  </SettingsGroup>
  <PostroomModal
    v-model:open="confirmRemove"
    title="Remove public key?"
    description="Signatures made with this key will show an unknown signer on the next check."
  >
    <template #footer>
      <UButton variant="ghost" color="neutral" @click="confirmRemove = false">Cancel</UButton>
      <UButton color="error" @click="remove">Remove key</UButton>
    </template>
  </PostroomModal>
</template>
