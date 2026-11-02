<script setup lang="ts">
import {
  connectedProviders,
  providerChoices,
  type ConnectedAccountView,
  type ConnectedProvider,
  type GroupwareServiceSummary,
  type MailServiceSummary,
} from '../../shared/connected-accounts'
import type { GroupwareAccountKind } from '../../shared/groupware'
import { requestErrorMessage } from '~/utils/request-error'
import { relativeTime } from '~/utils/background-jobs'

const {
  data,
  error: loadError,
  refresh,
} = await useFetch<{ accounts: ConnectedAccountView[] }>('/api/settings/accounts')
type StatusMailboxes = {
  mail: { mailboxes: { mail_account_id: number | null; path: string; selectable: number }[] }
}
const { data: status, refresh: refreshStatus } = await useFetch<StatusMailboxes>('/api/status')
const accounts = computed(() => data.value?.accounts || [])
const toast = useToast()
const now = ref(Date.now())

/** One list of everything connected; each account is labelled with what it covers. */
function covers(account: ConnectedAccountView) {
  const kinds = account.groupware.map(item => item.kind)
  return [
    account.mail.length && { label: 'Mail', icon: 'i-lucide-mail', tone: 'blue' },
    kinds.some(kind => kind !== 'carddav') && {
      label: 'Calendar',
      icon: 'i-lucide-calendar-days',
      tone: 'emerald',
    },
    kinds.some(kind => kind !== 'caldav') && {
      label: 'Contacts',
      icon: 'i-lucide-contact-round',
      tone: 'violet',
    },
  ].filter(Boolean) as { label: string; icon: string; tone: string }[]
}
const look = (provider: ConnectedProvider) => connectedProviders[provider] || connectedProviders.imap
const presets = ['icloud', 'fastmail', 'gmail', 'yahoo'] as const
type Preset = (typeof presets)[number]
const isPreset = (provider: ConnectedProvider): provider is Preset =>
  (presets as readonly string[]).includes(provider)
const groupwareKind = (provider: ConnectedProvider) =>
  (['nextcloud', 'caldav', 'carddav'] as string[]).includes(provider)
    ? (provider as GroupwareAccountKind)
    : null

/** What is open: the provider choice, a new account's form, or one service's editor. */
type Open =
  | { kind: 'choose' }
  | { kind: 'new'; provider: ConnectedProvider }
  | { kind: 'add-service'; accountId: number; service: 'mail' | GroupwareAccountKind }
  | { kind: 'edit-mail'; service: MailServiceSummary }
  | { kind: 'edit-groupware'; service: GroupwareServiceSummary }
  | null
const open = ref<Open>(null)
const removing = ref<number | null>(null)
const busy = ref('')
const boxesOf = (mailAccountId: number) =>
  (status.value?.mail.mailboxes || []).filter(box => box.mail_account_id === mailAccountId)

async function saved(message: string) {
  open.value = null
  toast.add({ title: message, description: 'Synchronizing now.' })
  await Promise.all([refresh(), refreshStatus()])
}
/** With several mailboxes, one is the default for new mail. */
const mailboxCount = computed(() => accounts.value.reduce((sum, account) => sum + account.mail.length, 0))
async function makeDefault(service: MailServiceSummary) {
  busy.value = `default:${service.id}`
  try {
    await $fetch(`/api/settings/mail/accounts/${service.id}/default`, { method: 'POST' })
    await Promise.all([refresh(), refreshStatus()])
  } catch (caught) {
    toast.add({ title: requestErrorMessage(caught, 'Could not change the default.'), color: 'error' })
  } finally {
    busy.value = ''
  }
}
/** The account whose name is being edited, with the draft name. */
const renaming = reactive({ id: 0, label: '' })
function startRename(account: ConnectedAccountView) {
  Object.assign(renaming, { id: account.id, label: account.label })
}
async function rename() {
  busy.value = `rename:${renaming.id}`
  try {
    await $fetch(`/api/settings/accounts/${renaming.id}`, {
      method: 'PATCH',
      body: { label: renaming.label },
    })
    renaming.id = 0
    await refresh()
  } catch (caught) {
    toast.add({ title: requestErrorMessage(caught, 'Could not rename this account.'), color: 'error' })
  } finally {
    busy.value = ''
  }
}
async function remove(account: ConnectedAccountView) {
  busy.value = `remove:${account.id}`
  try {
    await $fetch(`/api/settings/accounts/${account.id}`, { method: 'DELETE' })
    toast.add({ title: `${account.label} removed` })
    removing.value = null
    await Promise.all([refresh(), refreshStatus()])
  } catch (caught) {
    toast.add({ title: requestErrorMessage(caught, 'Could not remove this account.'), color: 'error' })
  } finally {
    busy.value = ''
  }
}
async function syncNow(service: GroupwareServiceSummary) {
  busy.value = `sync:${service.id}`
  try {
    await $fetch(`/api/settings/groupware/accounts/${service.id}/sync`, { method: 'POST' })
    toast.add({ title: `Synchronizing ${service.label}` })
  } catch (caught) {
    toast.add({ title: requestErrorMessage(caught, 'Could not start a sync.'), color: 'error' })
  } finally {
    busy.value = ''
  }
}
function provides(service: GroupwareServiceSummary) {
  return [
    service.kind !== 'carddav' &&
      `${service.calendars} ${service.calendars === 1 ? 'calendar' : 'calendars'}`,
    service.kind !== 'caldav' &&
      `${service.addressBooks} ${service.addressBooks === 1 ? 'address book' : 'address books'}`,
  ]
    .filter(Boolean)
    .join(' · ')
}
const serviceChoices = [
  { service: 'mail', label: 'Mail (IMAP)' },
  { service: 'nextcloud', label: 'Nextcloud' },
  { service: 'caldav', label: 'Calendar (CalDAV)' },
  { service: 'carddav', label: 'Contacts (CardDAV)' },
] as const
// ── Moving a service to another account card: drag it there, or use its Move menu ──
type ServiceRef = { kind: 'mail' | 'groupware'; id: number; from: number }
const serviceDrag = 'application/x-postroom-service'
const dropTarget = ref<number | null>(null)
function dragService(origin: DragEvent, service: ServiceRef) {
  if (!origin.dataTransfer) return
  origin.dataTransfer.setData(serviceDrag, JSON.stringify(service))
  origin.dataTransfer.effectAllowed = 'move'
}
function dragOver(origin: DragEvent, account: ConnectedAccountView) {
  if (!origin.dataTransfer?.types.includes(serviceDrag)) return
  origin.preventDefault()
  dropTarget.value = account.id
}
function dropService(origin: DragEvent, account: ConnectedAccountView) {
  dropTarget.value = null
  const service = JSON.parse(origin.dataTransfer?.getData(serviceDrag) || 'null') as ServiceRef | null
  if (service && service.from !== account.id) void moveService(service, account)
}
async function moveService(service: ServiceRef, account: ConnectedAccountView) {
  busy.value = `move:${service.kind}:${service.id}`
  try {
    await $fetch(`/api/settings/accounts/${account.id}/services`, {
      method: 'POST',
      body: { kind: service.kind, id: service.id },
    })
    await refresh()
    toast.add({ title: `Moved to ${account.label}`, icon: 'i-lucide-folder-input' })
  } catch (caught) {
    toast.add({ title: requestErrorMessage(caught, 'Could not move this service.'), color: 'error' })
  } finally {
    busy.value = ''
  }
}
const moveItems = (service: ServiceRef) =>
  accounts.value
    .filter(account => account.id !== service.from)
    .map(account => ({
      label: account.label,
      icon: look(account.provider).icon,
      onSelect: () => void moveService(service, account),
    }))
const isOpen = (kind: string, id?: number) =>
  open.value?.kind === kind &&
  (id === undefined ||
    ('service' in open.value && typeof open.value.service === 'object' && open.value.service.id === id))
</script>

<template>
  <div class="settings-stack">
    <UAlert
      v-if="loadError"
      color="error"
      description="Accounts could not be loaded. Refresh before editing."
    />
    <section v-else class="setting-group" aria-labelledby="accounts-list">
      <h3 id="accounts-list" class="setting-group-title">Accounts</h3>
      <p v-if="!accounts.length" class="settings-note muted">
        Connect your mail, calendars and contacts. Each account shows what it covers.
      </p>
      <ul class="account-list">
        <li
          v-for="account in accounts"
          :key="account.id"
          :class="['account-card', { 'drop-target': dropTarget === account.id }]"
          :data-account="account.id"
          @dragover="dragOver($event, account)"
          @dragleave.self="dropTarget = null"
          @drop.prevent="dropService($event, account)"
        >
          <header class="account-head">
            <span :class="['account-icon', `tone-${look(account.provider).tone}`]"
              ><UIcon :name="look(account.provider).icon"
            /></span>
            <div class="account-copy">
              <form v-if="renaming.id === account.id" class="account-rename" @submit.prevent="rename">
                <UInput
                  v-model="renaming.label"
                  size="sm"
                  maxlength="100"
                  autofocus
                  aria-label="Account name"
                  placeholder="Use the mailbox or server name"
                  @keydown.esc="renaming.id = 0"
                />
                <UButton type="submit" size="sm" :loading="busy === `rename:${account.id}`">Save</UButton>
                <UButton size="sm" variant="ghost" color="neutral" @click="renaming.id = 0">Cancel</UButton>
              </form>
              <strong v-else class="account-title"
                >{{ account.label
                }}<UButton
                  size="xs"
                  variant="ghost"
                  color="neutral"
                  icon="i-lucide-pencil"
                  :aria-label="`Rename ${account.label}`"
                  @click="startRename(account)"
              /></strong>
              <span class="account-covers">
                <span
                  v-for="item in covers(account)"
                  :key="item.label"
                  :class="['account-cover', `tone-${item.tone}`]"
                  ><UIcon :name="item.icon" />{{ item.label }}</span
                >
              </span>
            </div>
            <UButton
              size="sm"
              variant="ghost"
              color="error"
              icon="i-lucide-trash-2"
              :aria-label="`Remove ${account.label}`"
              @click="removing = removing === account.id ? null : account.id"
            />
          </header>

          <ul class="account-services">
            <li v-for="service in account.mail" :key="`mail-${service.id}`">
              <div
                class="account-service"
                :draggable="accounts.length > 1"
                @dragstart="dragService($event, { kind: 'mail', id: service.id, from: account.id })"
              >
                <UIcon name="i-lucide-mail" />
                <span
                  ><strong>Mail</strong> {{ service.email || service.user }} ·
                  <span class="muted">{{ service.host }}</span></span
                >
                <template v-if="mailboxCount > 1">
                  <UBadge
                    v-if="service.isDefault"
                    size="sm"
                    variant="subtle"
                    title="New mail is sent from here"
                    >Default</UBadge
                  >
                  <UButton
                    v-else
                    size="sm"
                    variant="ghost"
                    color="neutral"
                    :loading="busy === `default:${service.id}`"
                    @click="makeDefault(service)"
                    >Make default</UButton
                  >
                </template>
                <UDropdownMenu
                  v-if="accounts.length > 1"
                  :items="moveItems({ kind: 'mail', id: service.id, from: account.id })"
                >
                  <UButton
                    size="sm"
                    variant="ghost"
                    color="neutral"
                    icon="i-lucide-folder-input"
                    :loading="busy === `move:mail:${service.id}`"
                    :aria-label="`Move ${service.email || service.user} to another account`"
                    title="Move to another account, or drag it onto one"
                  />
                </UDropdownMenu>
                <UButton
                  size="sm"
                  variant="ghost"
                  color="neutral"
                  @click="open = { kind: 'edit-mail', service }"
                  >Edit</UButton
                >
              </div>
              <MailServiceForm
                v-if="isOpen('edit-mail', service.id)"
                :account="service"
                :folders="boxesOf(service.id)"
                @saved="saved('Mailbox saved')"
                @cancel="open = null"
              />
            </li>
            <li v-for="service in account.groupware" :key="`dav-${service.id}`">
              <div
                class="account-service"
                :draggable="accounts.length > 1"
                @dragstart="dragService($event, { kind: 'groupware', id: service.id, from: account.id })"
              >
                <UIcon
                  :name="service.kind === 'carddav' ? 'i-lucide-contact-round' : 'i-lucide-calendar-days'"
                />
                <span
                  ><strong>{{ provides(service) }}</strong>
                  <span class="muted">
                    ·
                    <template v-if="service.syncedAt"
                      >synced {{ relativeTime(service.syncedAt, now) }}</template
                    ><template v-else>waiting for the first sync</template></span
                  ></span
                >
                <UButton
                  size="sm"
                  variant="ghost"
                  color="neutral"
                  icon="i-lucide-refresh-cw"
                  :aria-label="`Sync ${service.label} now`"
                  :loading="busy === `sync:${service.id}`"
                  @click="syncNow(service)"
                />
                <UDropdownMenu
                  v-if="accounts.length > 1"
                  :items="moveItems({ kind: 'groupware', id: service.id, from: account.id })"
                >
                  <UButton
                    size="sm"
                    variant="ghost"
                    color="neutral"
                    icon="i-lucide-folder-input"
                    :loading="busy === `move:groupware:${service.id}`"
                    :aria-label="`Move ${service.label} to another account`"
                    title="Move to another account, or drag it onto one"
                  />
                </UDropdownMenu>
                <UButton
                  size="sm"
                  variant="ghost"
                  color="neutral"
                  @click="open = { kind: 'edit-groupware', service }"
                  >Edit</UButton
                >
              </div>
              <p v-if="service.error" class="error-text account-error">{{ service.error }}</p>
              <GroupwareServiceForm
                v-if="isOpen('edit-groupware', service.id)"
                :kind="service.kind"
                :account="service"
                @saved="saved('Account saved')"
                @cancel="open = null"
              />
            </li>
          </ul>

          <div
            v-if="open?.kind === 'add-service' && open.accountId === account.id"
            class="account-add-service"
          >
            <MailServiceForm
              v-if="open.service === 'mail'"
              :connected-account-id="account.id"
              @saved="saved('Mailbox connected')"
              @cancel="open = null"
            />
            <GroupwareServiceForm
              v-else
              :kind="open.service"
              :connected-account-id="account.id"
              @saved="saved('Connected')"
              @cancel="open = null"
            />
          </div>
          <div v-else class="account-more">
            <span class="muted">Add to this account:</span>
            <UButton
              v-for="choice in serviceChoices"
              :key="choice.service"
              size="xs"
              variant="ghost"
              color="neutral"
              @click="open = { kind: 'add-service', accountId: account.id, service: choice.service }"
              >{{ choice.label }}</UButton
            >
          </div>

          <div v-if="removing === account.id" class="account-confirm">
            <p>
              Remove <strong>{{ account.label }}</strong
              >? Its mail, calendars and contacts disappear from Postroom. Nothing on the server changes, and
              you can connect it again later.
            </p>
            <div class="settings-actions">
              <UButton color="error" :loading="busy === `remove:${account.id}`" @click="remove(account)"
                >Remove account</UButton
              >
              <UButton variant="ghost" color="neutral" @click="removing = null">Cancel</UButton>
            </div>
          </div>
        </li>
      </ul>

      <button
        v-if="!open || open.kind.startsWith('edit') || open.kind === 'add-service'"
        type="button"
        class="account-add"
        @click="open = { kind: 'choose' }"
      >
        <span>{{ accounts.length ? 'Add another account' : 'Add an account' }}</span>
        <UIcon name="i-lucide-plus" />
      </button>
      <div v-else class="account-panel">
        <div class="account-panel-head">
          <strong>{{
            open.kind === 'new' ? `Connect ${look(open.provider).label}` : 'What would you like to connect?'
          }}</strong>
          <UButton
            v-if="open.kind === 'new'"
            size="sm"
            variant="ghost"
            color="neutral"
            icon="i-lucide-arrow-left"
            @click="open = { kind: 'choose' }"
            >Back</UButton
          >
          <UButton v-else size="sm" variant="ghost" color="neutral" @click="open = null">Cancel</UButton>
        </div>
        <div v-if="open.kind === 'choose'" class="account-kinds">
          <button
            v-for="provider in providerChoices"
            :key="provider"
            type="button"
            :class="['account-kind', `tone-${look(provider).tone}`]"
            :data-provider="provider"
            @click="open = { kind: 'new', provider }"
          >
            <span class="account-icon"><UIcon :name="look(provider).icon" /></span>
            <strong>{{ look(provider).label }}</strong>
            <span>{{ look(provider).provides }}</span>
          </button>
        </div>
        <template v-else-if="open.kind === 'new'">
          <PresetAccountForm
            v-if="isPreset(open.provider)"
            :provider="open.provider"
            @saved="saved(`${look(open.provider).label} connected`)"
            @cancel="open = null"
          />
          <GroupwareServiceForm
            v-else-if="groupwareKind(open.provider)"
            :kind="groupwareKind(open.provider)!"
            @saved="saved('Connected')"
            @cancel="open = null"
          />
          <MailServiceForm v-else @saved="saved('Mailbox connected')" @cancel="open = null" />
        </template>
      </div>
      <p class="settings-note muted account-footnote">
        Passwords are encrypted for your account. Removing an account only removes what Postroom stored.
      </p>
    </section>

    <MailSettings />
    <GroupwarePreferences v-if="accounts.some(account => account.groupware.length)" />
  </div>
</template>

<style scoped>
.account-list {
  display: grid;
  gap: 10px;
  padding: 0;
  margin: 12px 0;
  list-style: none;
}

.account-card {
  display: grid;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.account-card.drop-target {
  background: var(--selected);
  border-color: var(--accent);
}

.account-service[draggable='true'] {
  cursor: grab;
}

.account-head {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 12px;
  align-items: center;
}

.account-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 36px;
  height: 36px;
  color: var(--tone);
  background: color-mix(in oklab, var(--tone) 15%, transparent);
  border-radius: 10px;
}

.account-copy {
  display: grid;
  gap: 4px;
  min-width: 0;
  font-size: 14px;
}

.account-title {
  display: flex;
  gap: 4px;
  align-items: center;
}

.account-rename {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.account-covers {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.account-cover {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  padding: 1px 8px;
  font-size: 12px;
  color: var(--tone);
  background: color-mix(in oklab, var(--tone) 12%, transparent);
  border-radius: 999px;
}

.account-services {
  display: grid;
  gap: 6px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.account-service {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  grid-auto-columns: auto;
  grid-auto-flow: column;
  gap: 8px;
  align-items: center;
  min-height: 34px;
  padding: 2px 4px 2px 10px;
  font-size: 13px;
  background: color-mix(in oklab, var(--subtle) 50%, transparent);
  border-radius: var(--radius-control);
}

.account-service > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.account-error {
  margin: 4px 10px 0;
  font-size: 12px;
}

.account-more {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  align-items: center;
  font-size: 12px;
}

.account-more > .muted {
  margin-right: 4px;
}

.account-confirm {
  padding-top: 10px;
  font-size: 13px;
  border-top: 1px solid var(--line);
}

.account-add {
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

.account-add:hover,
.account-add:focus-visible {
  color: var(--ui-text-highlighted);
  border-color: color-mix(in oklab, var(--accent) 60%, transparent);
}

.account-add .iconify {
  width: 20px;
  height: 20px;
  color: var(--accent);
}

.account-panel {
  display: grid;
  gap: 14px;
  padding: 16px;
  border: 1.5px solid color-mix(in oklab, var(--accent) 40%, var(--line));
  border-radius: var(--radius-card);
}

.account-panel-head {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  font-size: 14px;
}

.account-kinds {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}

.account-kind {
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

.account-kind:hover,
.account-kind:focus-visible {
  border-color: color-mix(in oklab, var(--tone) 55%, transparent);
  transform: translateY(-1px);
}

.account-kind strong {
  font-size: 14px;
  color: var(--ui-text-highlighted);
}

.account-footnote {
  margin-top: 12px;
}

:deep(.service-form) {
  display: grid;
  gap: 12px;
  padding: 14px;
  margin-top: 6px;
  border: 1px solid color-mix(in oklab, var(--accent) 35%, var(--line));
  border-radius: var(--radius-card);
}

.account-panel :deep(.service-form) {
  padding: 0;
  margin: 0;
  border: 0;
}

:deep(.service-subhead) {
  margin-top: 6px;
  font-size: 13px;
}

:deep(.service-choices) {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
}

@media (width <= 640px) {
  .account-service {
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-auto-flow: row;
  }

  .account-service > span {
    grid-column: 2 / -1;
  }
}
</style>
