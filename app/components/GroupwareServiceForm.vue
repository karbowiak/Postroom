<script setup lang="ts">
import {
  groupwareAccountKinds,
  groupwareSyncIntervals,
  type GroupwareAccountKind,
} from '../../shared/groupware'
import type { GroupwareServiceSummary } from '../../shared/connected-accounts'
import { requestErrorMessage } from '~/utils/request-error'

/** Adds calendars or contacts (Nextcloud, CalDAV, CardDAV) to an account, or edits them. */
const props = defineProps<{
  kind: GroupwareAccountKind
  account?: GroupwareServiceSummary | null
  connectedAccountId?: number
}>()
const emit = defineEmits<{ saved: []; cancel: [] }>()
const look = computed(() => groupwareAccountKinds.find(item => item.kind === props.kind)!)
const draft = reactive({
  label: props.account?.label || '',
  url: props.account?.url || '',
  user: props.account?.user || '',
  password: '',
  syncMinutes: props.account?.syncMinutes ?? null,
})
const busy = ref('')
const error = ref('')
const notice = ref('')
const intervals = [
  { label: 'Default interval', value: -1 },
  ...groupwareSyncIntervals.map(item => ({ label: item.label, value: item.value })),
]
const interval = computed({
  get: () => draft.syncMinutes ?? -1,
  set: value => (draft.syncMinutes = value === -1 ? null : value),
})
const body = () => ({
  kind: props.kind,
  label: draft.label,
  url: draft.url,
  user: draft.user,
  password: draft.password || undefined,
  syncMinutes: draft.syncMinutes,
  connectedAccountId: props.connectedAccountId,
})
async function run(name: string, work: () => Promise<void>, fallback: string) {
  busy.value = name
  error.value = notice.value = ''
  try {
    await work()
  } catch (caught) {
    error.value = requestErrorMessage(caught, fallback)
  } finally {
    busy.value = ''
  }
}
const test = () =>
  run(
    'test',
    async () => {
      const result = await $fetch<{ calendars: number; addressBooks: number }>(
        '/api/settings/groupware/accounts/test',
        { method: 'POST', body: { ...body(), id: props.account?.id } },
      )
      notice.value = [
        props.kind !== 'carddav' && `${result.calendars} calendars`,
        props.kind !== 'caldav' && `${result.addressBooks} address books`,
      ]
        .filter(Boolean)
        .join(' and ')
        .concat(' found. The login works.')
    },
    'Connection failed. Check the server address, username and app password.',
  )
const save = () =>
  run(
    'save',
    async () => {
      await $fetch(
        props.account
          ? `/api/settings/groupware/accounts/${props.account.id}`
          : '/api/settings/groupware/accounts',
        { method: props.account ? 'PUT' : 'POST', body: body() },
      )
      emit('saved')
    },
    'Could not save the account.',
  )
</script>
<template>
  <form class="service-form settings-form" @submit.prevent="save">
    <UFormField label="Name" help="How it appears in lists, e.g. Work or Family."
      ><UInput v-model="draft.label" maxlength="80" :placeholder="look.label" class="w-full"
    /></UFormField>
    <!-- &#47; keeps a literal "//" out of the attribute; the type checker misreads it as a comment. -->
    <UFormField label="Server URL" :help="look.urlHint"
      ><UInput v-model="draft.url" type="url" required placeholder="https:&#47;&#47;" class="w-full"
    /></UFormField>
    <div class="settings-form-grid">
      <UFormField label="Username"
        ><UInput v-model="draft.user" autocomplete="username" required class="w-full"
      /></UFormField>
      <UFormField
        :label="kind === 'nextcloud' ? 'App password' : 'Password or app password'"
        :help="account ? 'Leave blank to keep the saved password.' : undefined"
        ><UInput
          v-model="draft.password"
          type="password"
          autocomplete="new-password"
          :required="!account"
          class="w-full"
      /></UFormField>
    </div>
    <p v-if="kind === 'nextcloud'" class="settings-note muted">
      Create an app password in Nextcloud → Personal settings → Security.
    </p>
    <UFormField label="Sync"><USelect v-model="interval" :items="intervals" class="w-full" /></UFormField>
    <p v-if="account" class="settings-note muted">
      A different server or username replaces these calendars and contacts with the new ones.
    </p>
    <UAlert v-if="error" color="error" variant="soft" :description="error" />
    <p v-if="notice" role="status" class="muted">{{ notice }}</p>
    <div class="settings-actions">
      <UButton type="submit" :loading="busy === 'save'" :disabled="!!busy">{{
        account ? 'Save' : 'Connect'
      }}</UButton>
      <UButton variant="outline" color="neutral" :loading="busy === 'test'" :disabled="!!busy" @click="test"
        >Test connection</UButton
      >
      <UButton variant="ghost" color="neutral" @click="emit('cancel')">Cancel</UButton>
    </div>
  </form>
</template>
