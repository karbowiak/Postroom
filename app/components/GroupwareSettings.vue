<script setup lang="ts">
import {
  groupwareAccountKinds,
  groupwareSyncIntervals,
  type GroupwareAccountKind,
} from '../../shared/groupware'
import { requestErrorMessage } from '~/utils/request-error'
import { relativeTime } from '~/utils/background-jobs'

type Account = {
  id: number
  kind: GroupwareAccountKind
  label: string
  url: string
  user: string
  syncMinutes: number | null
  syncedAt: number | null
  error: string | null
  calendars: number
  addressBooks: number
}
const { data, error: loadError, refresh } = await useFetch<{ accounts: Account[] }>('/api/settings/groupware')
const accounts = computed(() => data.value?.accounts || [])
const toast = useToast()
const now = ref(Date.now())

/** null: list only · 'choose': type tiles · a kind: the form for a new account · a number: editing it. */
const editing = ref<null | 'choose' | GroupwareAccountKind | number>(null)
const draft = reactive({ label: '', url: '', user: '', password: '', syncMinutes: null as number | null })
const busy = ref('')
const error = ref('')
const notice = ref('')
const removing = ref<Account | null>(null)

const editedAccount = computed(() =>
  typeof editing.value === 'number'
    ? accounts.value.find(account => account.id === editing.value)
    : undefined,
)
const kind = computed<GroupwareAccountKind | null>(() =>
  typeof editing.value === 'number'
    ? editedAccount.value?.kind || null
    : editing.value && editing.value !== 'choose'
      ? editing.value
      : null,
)
const look = (value: GroupwareAccountKind) => groupwareAccountKinds.find(item => item.kind === value)!
const intervals = computed(() => [
  { label: 'Default interval', value: -1 },
  ...groupwareSyncIntervals.map(item => ({ label: item.label, value: item.value })),
])
const interval = computed({
  get: () => draft.syncMinutes ?? -1,
  set: value => (draft.syncMinutes = value === -1 ? null : value),
})

function open(target: 'choose' | GroupwareAccountKind | Account) {
  error.value = notice.value = ''
  removing.value = null
  if (typeof target === 'object') {
    Object.assign(draft, {
      label: target.label,
      url: target.url,
      user: target.user,
      password: '',
      syncMinutes: target.syncMinutes,
    })
    editing.value = target.id
    return
  }
  if (target !== 'choose') {
    Object.assign(draft, { label: '', url: '', user: '', password: '', syncMinutes: null })
  }
  editing.value = target
}
const body = () => ({
  kind: kind.value,
  label: draft.label,
  url: draft.url,
  user: draft.user,
  password: draft.password || undefined,
  syncMinutes: draft.syncMinutes,
})
async function run(name: string, work: () => Promise<void>, fallback: string) {
  busy.value = name
  error.value = notice.value = ''
  try {
    await work()
  } catch (e) {
    error.value = requestErrorMessage(e, fallback)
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
        { method: 'POST', body: { ...body(), id: editedAccount.value?.id } },
      )
      notice.value = [
        kind.value !== 'carddav' && `${result.calendars} calendars`,
        kind.value !== 'caldav' && `${result.addressBooks} address books`,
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
      const existing = editedAccount.value
      await $fetch(
        existing ? `/api/settings/groupware/accounts/${existing.id}` : '/api/settings/groupware/accounts',
        { method: existing ? 'PUT' : 'POST', body: body() },
      )
      toast.add({
        title: existing ? 'Account saved' : `${look(kind.value!).label} connected`,
        description: 'Synchronizing now.',
      })
      editing.value = null
      await refresh()
    },
    'Could not save the account.',
  )
const remove = () =>
  run(
    'remove',
    async () => {
      await $fetch(`/api/settings/groupware/accounts/${removing.value!.id}`, { method: 'DELETE' })
      toast.add({ title: `${removing.value!.label} removed` })
      removing.value = null
      editing.value = null
      await refresh()
    },
    'Could not remove the account.',
  )
const syncNow = (account: Account) =>
  run(
    `sync:${account.id}`,
    async () => {
      await $fetch(`/api/settings/groupware/accounts/${account.id}/sync`, { method: 'POST' })
      toast.add({ title: `Synchronizing ${account.label}` })
    },
    'Could not start a sync.',
  )
function provides(account: Account) {
  const parts = [
    account.kind !== 'carddav' &&
      `${account.calendars} ${account.calendars === 1 ? 'calendar' : 'calendars'}`,
    account.kind !== 'caldav' &&
      `${account.addressBooks} ${account.addressBooks === 1 ? 'address book' : 'address books'}`,
  ].filter(Boolean)
  return parts.join(' · ')
}
</script>

<template>
  <div class="settings-stack">
    <UAlert
      v-if="loadError"
      color="error"
      description="Groupware settings could not be loaded. Refresh before editing."
    />
    <section v-else class="setting-group" aria-labelledby="groupware-accounts">
      <h3 id="groupware-accounts" class="setting-group-title">Accounts</h3>
      <p class="settings-note muted">
        Calendars and contacts from one or more servers. Calendar and Contacts appear in the navigation once
        an account provides them.
      </p>

      <ul class="gw-accounts">
        <li v-for="account in accounts" :key="account.id" :class="['gw-account', `tone-${account.kind}`]">
          <span class="gw-icon"><UIcon :name="look(account.kind).icon" /></span>
          <div class="gw-copy">
            <strong
              >{{ account.label }}
              <UBadge size="sm" variant="subtle" color="neutral">{{
                look(account.kind).label
              }}</UBadge></strong
            >
            <span>{{ account.user }} · {{ account.url.replace(/^https?:\/\//, '') }}</span>
            <span
              >{{ provides(account) }} ·
              <template v-if="account.syncedAt">synced {{ relativeTime(account.syncedAt, now) }}</template
              ><template v-else>waiting for the first sync</template></span
            >
            <span v-if="account.error" class="error-text gw-error">{{ account.error }}</span>
          </div>
          <div class="gw-actions">
            <UButton
              size="sm"
              variant="ghost"
              color="neutral"
              icon="i-lucide-refresh-cw"
              :aria-label="`Sync ${account.label} now`"
              :loading="busy === `sync:${account.id}`"
              @click="syncNow(account)"
            />
            <UButton size="sm" variant="ghost" color="neutral" @click="open(account)">Edit</UButton>
            <UButton
              size="sm"
              variant="ghost"
              color="error"
              icon="i-lucide-trash-2"
              :aria-label="`Remove ${account.label}`"
              @click="removing = account"
            />
          </div>
          <div v-if="removing?.id === account.id" class="gw-confirm">
            <p>
              Remove <strong>{{ account.label }}</strong
              >? Its calendars and contacts disappear from Postroom. Nothing on the server changes, and you
              can connect it again later.
            </p>
            <div class="settings-actions">
              <UButton color="error" :loading="busy === 'remove'" @click="remove">Remove account</UButton>
              <UButton variant="ghost" color="neutral" @click="removing = null">Cancel</UButton>
            </div>
          </div>
        </li>
      </ul>

      <button v-if="editing === null" type="button" class="gw-add" @click="open('choose')">
        <span>{{ accounts.length ? 'Add another account' : 'Add a calendar or contacts account' }}</span>
        <UIcon name="i-lucide-plus" />
      </button>

      <div v-else-if="editing === 'choose'" class="gw-panel">
        <div class="gw-panel-head">
          <strong>What would you like to connect?</strong>
          <UButton size="sm" variant="ghost" color="neutral" @click="editing = null">Cancel</UButton>
        </div>
        <div class="gw-kinds">
          <button
            v-for="item in groupwareAccountKinds"
            :key="item.kind"
            type="button"
            :class="['gw-kind', `tone-${item.kind}`]"
            @click="open(item.kind)"
          >
            <span class="gw-icon"><UIcon :name="item.icon" /></span>
            <strong>{{ item.label }}</strong>
            <span>{{ item.provides }}</span>
          </button>
        </div>
      </div>

      <form v-else-if="kind" class="gw-panel settings-form" @submit.prevent="save">
        <div class="gw-panel-head">
          <strong
            ><span :class="['gw-icon', 'gw-icon-small', `tone-${kind}`]"
              ><UIcon :name="look(kind).icon"
            /></span>
            {{ editedAccount ? `Edit ${editedAccount.label}` : `Connect ${look(kind).label}` }}</strong
          >
          <UButton
            v-if="!editedAccount"
            size="sm"
            variant="ghost"
            color="neutral"
            icon="i-lucide-arrow-left"
            @click="editing = 'choose'"
            >Back</UButton
          >
        </div>
        <p v-if="editedAccount" class="settings-note muted">
          The account type stays {{ look(kind).label }}. To switch, remove it and add a new account.
        </p>
        <UFormField label="Name" help="How it appears in lists, e.g. Work or Family."
          ><UInput v-model="draft.label" maxlength="80" :placeholder="look(kind).label" class="w-full"
        /></UFormField>
        <UFormField label="Server URL" :help="look(kind).urlHint"
          ><UInput v-model="draft.url" type="url" required placeholder="https://" class="w-full"
        /></UFormField>
        <div class="settings-form-grid">
          <UFormField label="Username"
            ><UInput v-model="draft.user" autocomplete="username" required class="w-full"
          /></UFormField>
          <UFormField
            :label="kind === 'nextcloud' ? 'App password' : 'Password or app password'"
            :help="editedAccount ? 'Leave blank to keep the saved password.' : undefined"
            ><UInput
              v-model="draft.password"
              type="password"
              autocomplete="new-password"
              :required="!editedAccount"
              class="w-full"
          /></UFormField>
        </div>
        <p v-if="kind === 'nextcloud'" class="settings-note muted">
          Create an app password in Nextcloud → Personal settings → Security.
        </p>
        <UFormField label="Sync"><USelect v-model="interval" :items="intervals" class="w-full" /></UFormField>
        <p v-if="editedAccount" class="settings-note muted">
          A different server or username replaces this account's calendars and contacts with the new ones.
        </p>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
        <p v-if="notice" role="status" class="muted">{{ notice }}</p>
        <div class="settings-actions">
          <UButton type="submit" :loading="busy === 'save'" :disabled="!!busy">{{
            editedAccount ? 'Save account' : 'Connect'
          }}</UButton>
          <UButton
            variant="outline"
            color="neutral"
            :loading="busy === 'test'"
            :disabled="!!busy"
            @click="test"
            >Test connection</UButton
          >
          <UButton variant="ghost" color="neutral" @click="editing = null">Cancel</UButton>
        </div>
      </form>
      <p class="settings-note muted gw-footnote">
        Passwords are encrypted in PostgreSQL for your account. Removing an account only removes what Postroom
        stored.
      </p>
    </section>
    <GroupwarePreferences v-if="accounts.length" />
  </div>
</template>

<style scoped>
.tone-nextcloud {
  --tone: var(--c-sky, #38bdf8);
}

.tone-caldav {
  --tone: var(--c-emerald, #34d399);
}

.tone-carddav {
  --tone: var(--c-violet, #a78bfa);
}

.gw-accounts {
  display: grid;
  gap: 10px;
  padding: 0;
  margin: 12px 0;
  list-style: none;
}

.gw-account {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 12px;
  align-items: start;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.gw-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 36px;
  height: 36px;
  color: var(--tone);
  background: color-mix(in oklab, var(--tone) 15%, transparent);
  border-radius: 10px;
}

.gw-icon-small {
  display: inline-grid;
  width: 26px;
  height: 26px;
  margin-right: 6px;
  vertical-align: middle;
  border-radius: 8px;
}

.gw-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
  font-size: 13px;
}

.gw-copy strong {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.gw-copy > span {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.gw-copy > .gw-error {
  margin-top: 4px;
  white-space: normal;
}

.gw-actions {
  display: flex;
  gap: 2px;
  align-items: center;
}

.gw-confirm {
  grid-column: 1 / -1;
  padding-top: 10px;
  font-size: 13px;
  border-top: 1px solid var(--line);
}

.gw-add {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 56px;
  padding: 0 16px;
  font-size: 13px;
  color: var(--muted);
  cursor: pointer;
  background: transparent;
  border: 1.5px dashed var(--line);
  border-radius: var(--radius-card);
  transition:
    border-color 0.15s ease-out,
    color 0.15s ease-out;
}

.gw-add:hover,
.gw-add:focus-visible {
  color: var(--ui-text-highlighted);
  border-color: color-mix(in oklab, var(--accent) 60%, transparent);
}

.gw-add .iconify {
  width: 20px;
  height: 20px;
  color: var(--accent);
}

.gw-panel {
  display: grid;
  gap: 14px;
  padding: 16px;
  border: 1.5px solid color-mix(in oklab, var(--accent) 40%, var(--line));
  border-radius: var(--radius-card);
}

.gw-panel-head {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  font-size: 14px;
}

.gw-kinds {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}

.gw-kind {
  display: grid;
  gap: 6px;
  align-content: start;
  justify-items: start;
  padding: 14px;
  font-size: 12px;
  color: var(--muted);
  text-align: left;
  cursor: pointer;
  background: color-mix(in oklab, var(--subtle) 50%, transparent);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  transition:
    border-color 0.15s ease-out,
    transform 0.15s ease-out;
}

.gw-kind:hover,
.gw-kind:focus-visible {
  border-color: color-mix(in oklab, var(--tone) 55%, transparent);
  transform: translateY(-1px);
}

.gw-kind strong {
  font-size: 14px;
  color: var(--ui-text-highlighted);
}

.gw-footnote {
  margin-top: 12px;
}

@media (width <= 640px) {
  .gw-account {
    grid-template-columns: auto minmax(0, 1fr);
  }

  .gw-actions {
    grid-column: 1 / -1;
    justify-content: flex-end;
  }
}
</style>
