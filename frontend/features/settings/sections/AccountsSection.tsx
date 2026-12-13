// Accounts, ported from the reference's AccountsSettings.vue: one list of everything connected
// from the unified GET /api/accounts tree, each account labelled with what it covers, its services
// with their actions, and the add flows.
import { computed, signal, untracked, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import type { MailAccount } from '../../../api/types'
import { accountHost, accountUser } from '../../../data/accounts'
import { toneToken } from '../../../data/settings'
import { plural, relativeTime } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { sharedKeys } from '../../../state/shared'
import { Alert, Badge, Button, TextField } from '../../../ui/controls'
import { Icon } from '../../../ui/primitives'
import { isPhone, tokenColor, focusRing } from '../../../ui/theme'
import { si } from '../icons'
import { IconTile, LoadError, Note, SettingsGroup, useSettingsAction } from '../kit'
import { connectedProviders, manualChoices, presetProvides } from './accountProviders'
import type { ConnectedProvider, GroupwareKind, ProviderLook } from './accountProviders'
import { GroupwareServiceForm } from './GroupwareServiceForm'
import type { GroupwareTarget } from './GroupwareServiceForm'
import { MailServiceForm } from './MailServiceForm'
import { PresetAccountForm } from './PresetAccountForm'
import { lookClass } from '../../../ui/look'

/** One groupware login on a card: a Nextcloud account (both services) or one DAV service. */
interface GroupwareRow extends GroupwareTarget {
  account: MailAccount
  services: MailAccount[]
  calendars: number
  addressBooks: number
  syncedAt: number | null
  error: string | null
}

interface AccountCard {
  key: string
  id: number
  label: string
  provider: ConnectedProvider
  account: MailAccount
  mail: MailAccount[]
  groupware: GroupwareRow[]
}

type Open =
  | { kind: 'choose' }
  | { kind: 'new'; provider: ConnectedProvider }
  | { kind: 'add-service'; card: string; service: 'mail' | GroupwareKind }
  | { kind: 'edit-mail'; id: number }
  | { kind: 'edit-groupware'; key: string }
  | null

const serviceChoices = [
  { service: 'mail', label: 'Mail (IMAP)' },
  { service: 'nextcloud', label: 'Nextcloud' },
  { service: 'caldav', label: 'Calendar (CalDAV)' },
  { service: 'carddav', label: 'Contacts (CardDAV)' },
] as const

const look = (provider: string): ProviderLook => connectedProviders[provider as ConnectedProvider] ?? connectedProviders.imap

/** What an account covers, as the colored labels under its name. */
function covers(card: AccountCard) {
  const kinds = card.groupware.map(row => row.kind)
  return [
    card.mail.length ? { label: 'Mail', icon: si.mail, tone: 'blue' as const } : null,
    kinds.some(kind => kind !== 'carddav') ? { label: 'Calendar', icon: si['calendar-days'], tone: 'emerald' as const } : null,
    kinds.some(kind => kind !== 'caldav') ? { label: 'Contacts', icon: si['contact-round'], tone: 'violet' as const } : null,
  ].filter(item => item !== null)
}

function provides(row: GroupwareRow) {
  return [
    row.kind !== 'carddav' ? plural(row.calendars, 'calendar') : '',
    row.kind !== 'caldav' ? plural(row.addressBooks, 'address book') : '',
  ].filter(Boolean).join(' · ')
}

function renameInput(account: MailAccount, label: string): Schemas['AccountInput'] {
  if (account.type === 'group') return { type: 'group', label }
  if (account.type === 'mail') {
    return {
      type: 'mail',
      label,
      email: account.email ?? '',
      imap: {
        host: account.imap?.host ?? '',
        port: account.imap?.port ?? 993,
        security: account.imap?.security ?? 'tls',
        username: account.imap?.username ?? '',
      },
      smtp: account.smtp
        ? { host: account.smtp.host, port: account.smtp.port, security: account.smtp.security, username: account.smtp.username }
        : null,
      folders: account.folders ?? null,
      keywordMirroring: account.keywordMirroring,
      parentId: account.parentId ?? null,
      syncIntervalSeconds: account.syncIntervalSeconds ?? null,
    }
  }
  return {
    type: account.type,
    label,
    url: account.url ?? '',
    username: account.username ?? '',
    parentId: account.parentId ?? null,
    syncIntervalSeconds: account.syncIntervalSeconds ?? null,
  }
}

export function AccountsSection() {
  const { api, queries, toasts, mail, now, shared } = useWorkspace()
  const compose = shared.compose()
  const tree = shared.accounts()
  const calendars = queries.query(() => ['calendar', 'calendars'], () => api.get('/api/calendars'))
  const books = queries.query(() => ['contacts', 'books'], () => api.get('/api/address-books'))
  /** The well-known providers, their services and app-password help (GET /api/accounts/presets). */
  // Outside ['settings'], so settings writes do not refetch the fixed catalogue under an open form.
  const presets = queries.query(() => ['account-presets'], () => api.get('/api/accounts/presets'), { staleTime: 10 * 60_000 })
  const presetOf = (provider: ConnectedProvider | null) => presets.data()?.find(preset => preset.provider === provider)
  /** A choice as the chooser shows it: a preset's label and services from the backend, its look from here. */
  const choiceLook = (provider: ConnectedProvider): ProviderLook => {
    const preset = presetOf(provider)
    return preset ? { ...look(provider), label: preset.label, provides: presetProvides(preset.services) } : look(provider)
  }
  /** The presets the backend offers, then any server. */
  const choices = (): ConnectedProvider[] => [...(presets.data() ?? []).map(preset => preset.provider), ...manualChoices]

  const open = signal<Open>(null)
  const removing = signal<string | null>(null)
  // The key and the text are separate signals: a branch that read the text would rebuild the
  // field on every keystroke, and the field would lose the focus.
  const renamingKey = signal<string | null>(null)
  const renameText = signal('')
  const renaming = () => renamingKey() === null ? null : { key: renamingKey()!, label: renameText() }
  const startRename = (key: string, label: string) => { renameText.set(label); renamingKey.set(key) }
  const { busy, act } = useSettingsAction(undefined, { onError: message => toasts.notify({ title: message, tone: 'error' }) })

  const rowFor = (kind: GroupwareKind, account: MailAccount, list: MailAccount[]): GroupwareRow => {
    const ids = list.map(service => service.id)
    const synced = list.map(service => service.lastSyncedAt ?? 0)
    return {
      kind, id: account.id, label: account.label, url: account.url ?? '', account, services: list,
      username: account.username ?? '',
      syncSeconds: list[0]?.syncIntervalSeconds ?? account.syncIntervalSeconds ?? null,
      calendars: (calendars.data() ?? []).filter(c => ids.includes(c.accountId)).length,
      addressBooks: (books.data() ?? []).filter(b => ids.includes(b.accountId)).length,
      syncedAt: synced.length && synced.every(Boolean) ? Math.min(...synced) : null,
      error: list.find(service => service.lastError)?.lastError ?? account.lastError ?? null,
    }
  }

  const cards = computed<AccountCard[]>(() => {
    const roots = tree.data() ?? []
    const toGroupware = (node: MailAccount): GroupwareRow | null => {
      if (node.type === 'nextcloud') return rowFor('nextcloud', node, node.children.length ? node.children : [node])
      if (node.type === 'caldav' || node.type === 'carddav') return rowFor(node.type, node, [node])
      return null
    }
    return roots.map(account => {
      const providerRaw = account.provider ?? (account.type === 'mail' ? 'imap' : account.type)
      const provider = (providerRaw in connectedProviders ? providerRaw : 'imap') as ConnectedProvider
      if (account.type === 'group') {
        return {
          key: 'group-' + account.id, id: account.id, label: account.label, provider, account,
          mail: account.children.filter(child => child.type === 'mail'),
          groupware: account.children.map(toGroupware).filter((row): row is GroupwareRow => row !== null),
        }
      }
      if (account.type === 'nextcloud') {
        return {
          key: 'nextcloud-' + account.id, id: account.id, label: account.label, provider: 'nextcloud', account,
          mail: [], groupware: [toGroupware(account)!],
        }
      }
      if (account.type === 'mail') {
        return {
          key: 'mail-' + account.id, id: account.id, label: account.label, provider, account,
          mail: [account], groupware: [],
        }
      }
      return {
        key: 'dav-' + account.id, id: account.id, label: account.label, provider: account.type as ConnectedProvider, account,
        mail: [], groupware: [toGroupware(account)!].filter((row): row is GroupwareRow => row !== null),
      }
    })
  })
  const mailboxCount = () => mail.accounts.data()?.length ?? 0
  const defaultId = () => compose.data()?.defaultAccount ?? mail.accounts.data()?.[0]?.id ?? null
  const foldersOf = (id: number) => (mail.folders.data() ?? []).filter(box => box.accountId === id)

  async function refresh() {
    await Promise.all([
      queries.invalidate(['accounts']), queries.invalidate(['mail']), queries.invalidate(['settings']),
      queries.invalidate(['configuration']), queries.invalidate(['status']), queries.invalidate(['calendar']), queries.invalidate(['contacts']),
    ])
  }
  function saved(message: string) {
    open.set(null)
    toasts.notify({ title: message, description: 'Synchronizing now.', tone: 'success' })
  }

  const makeDefault = (account: MailAccount) => act(`default:${account.id}`, async () => {
    await api.patch('/api/configuration/mail/compose', { body: { defaultAccount: account.id } })
    await queries.invalidate(sharedKeys.compose)
  }, 'Could not change the default.')

  const rename = (card: AccountCard) => act(`rename:${card.key}`, async () => {
    const label = renaming()?.label.trim() ?? ''
    if (!label) throw new Error('Give the account a name.')
    await api.put('/api/accounts/{id}', { params: { id: card.id }, body: renameInput(card.account, label) })
    renamingKey.set(null)
    await refresh()
  }, 'Could not rename this account.')

  const remove = (card: AccountCard) => act(`remove:${card.key}`, async () => {
    await api.delete('/api/accounts/{id}', { params: { id: card.id } })
    toasts.notify({ title: `${card.label} removed` })
    removing.set(null)
    await refresh()
  }, 'Could not remove this account.')

  const syncNow = (row: GroupwareRow) => act(`sync:${row.kind}-${row.id}`, async () => {
    await api.post('/api/accounts/{id}/sync', { params: { id: row.id } })
    toasts.notify({ title: `Synchronizing ${row.label}` })
  }, 'Could not start a sync.')

  const isOpen = (value: Open) => JSON.stringify(open()) === JSON.stringify(value)
  const sameStrings = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])
  const sameNumbers = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i])
  const cardKeys = computed(() => cards().map(c => c.key), { equals: sameStrings })

  function ServiceRowShell(props: { children?: any; testID?: string }) {
    return <View testID={props.testID} class="flex-row items-center gap-2 min-h-10 py-1 border-t border-border">{props.children}</View>
  }

  function MailRow(props: { card: () => AccountCard; id: number }) {
    const account = () => props.card().mail.find(a => a.id === props.id)!
    const editing = computed(() => isOpen({ kind: 'edit-mail', id: props.id }))
    return <View>
      <ServiceRowShell testID={'mail-service-' + props.id}>
        <Icon src={si.mail} size={16} />
        <View class="flex-1 min-w-0 flex-row items-baseline">
          <Text class="text-small text-foreground truncate shrink">
            <Text class="font-semibold text-foreground-strong">Mail</Text>
            {` ${account().email || accountUser(account())} · `}
            <Text class="text-muted-foreground">{accountHost(account())}</Text>
          </Text>
        </View>
        {mailboxCount() > 1
          ? defaultId() === props.id
            ? <View testID={'mail-default-' + props.id} accessibilityLabel="New mail is sent from here"><Badge label="Default" tone="primary" /></View>
            : <Button testID={'make-default-' + props.id} label="Make default" size="sm" variant="ghost" tone="neutral"
              loading={busy() === `default:${props.id}`} press={() => void makeDefault(account())} />
          : null}
        <Button testID={'edit-mail-' + props.id} label="Edit" size="sm" variant="ghost" tone="neutral"
          press={() => open.set(editing() ? null : { kind: 'edit-mail', id: props.id })} />
      </ServiceRowShell>
      {editing()
        ? <MailServiceForm account={account()} folders={foldersOf(props.id)} saved={saved} cancel={() => open.set(null)} />
        : null}
    </View>
  }

  function DavRow(props: { card: () => AccountCard; keyId: string }) {
    const row = () => props.card().groupware.find(r => `${r.kind}-${r.id}` === props.keyId)!
    const editing = computed(() => isOpen({ kind: 'edit-groupware', key: props.keyId }))
    return <View>
      <ServiceRowShell testID={'dav-service-' + props.keyId}>
        <Icon src={row().kind === 'carddav' ? si['contact-round'] : si['calendar-days']} size={16} />
        <View class="flex-1 min-w-0">
          <Text class="text-small text-foreground truncate">
            <Text class="font-semibold text-foreground-strong">{provides(row())}</Text>
            <Text class="text-muted-foreground">{' · ' + (row().syncedAt ? `synced ${relativeTime(row().syncedAt, now())}` : 'waiting for the first sync')}</Text>
          </Text>
        </View>
        <Button icon={si['refresh-cw']} size="sm" variant="ghost" tone="neutral" accessibilityLabel={`Sync ${row().label} now`}
          testID={'sync-' + props.keyId} loading={busy() === `sync:${props.keyId}`} press={() => void syncNow(row())} />
        <Button testID={'edit-dav-' + props.keyId} label="Edit" size="sm" variant="ghost" tone="neutral"
          press={() => open.set(editing() ? null : { kind: 'edit-groupware', key: props.keyId })} />
      </ServiceRowShell>
      {row().error ? <Text class="mx-2.5 mt-1 text-meta text-c-red">{row().error}</Text> : null}
      {editing()
        ? <GroupwareServiceForm kind={row().kind} target={row()} saved={saved} cancel={() => open.set(null)} />
        : null}
    </View>
  }

  function Card(props: { cardKey: string; first: () => boolean }) {
    let cached: AccountCard | undefined
    const card = () => {
      const found = cards().find(c => c.key === props.cardKey)
      if (found) cached = found
      return found ?? cached!
    }
    const provider = () => look(card().provider)
    const mailIds = computed(() => card().mail.map(a => a.id), { equals: sameNumbers })
    const davKeys = computed(() => card().groupware.map(r => `${r.kind}-${r.id}`), { equals: sameStrings })
    const parentId = () => card().account.type === 'group' ? card().id : card().account.parentId ?? null
    const adding = computed(() => {
      const value = open()
      return value?.kind === 'add-service' && value.card === props.cardKey ? value.service : null
    })
    return <View testID={'account-' + props.cardKey} accessibilityLabel={card().label} class={'gap-2.5 py-3.5 ' + (props.first() ? '' : 'border-t border-border')}>
      <View class="flex-row items-center gap-3">
        <IconTile icon={provider().icon} tone={toneToken[provider().tone]} size={36} />
        <View class="flex-1 min-w-0 gap-1">
          {renamingKey() === props.cardKey
            ? <View class="flex-row flex-wrap items-center gap-1.5">
              <TextField testID="account-rename" class="w-[220px] h-8" accessibilityLabel="Account name" placeholder="Use the mailbox or server name"
                value={renameText()} change={renameText.set} submit={() => void rename(card())} />
              <Button testID="account-rename-save" label="Save" size="sm" loading={busy() === `rename:${props.cardKey}`} press={() => void rename(card())} />
              <Button label="Cancel" size="sm" variant="ghost" tone="neutral" press={() => renamingKey.set(null)} />
            </View>
            : <View class="flex-row items-center gap-1">
              <Text class="text-body font-semibold text-foreground-strong truncate shrink">{card().label}</Text>
              <Button icon={si.pencil} size="xs" variant="ghost" tone="neutral" accessibilityLabel={`Rename ${card().label}`}
                press={() => startRename(props.cardKey, card().label)} />
            </View>}
          <View class="flex-row flex-wrap gap-1.5">
            {covers(card()).map(item => <View class={`flex-row items-center gap-1 rounded-full px-2 py-px bg-${toneToken[item.tone]}/12`}>
              <Icon src={item.icon} size={12} color={tokenColor(toneToken[item.tone])} />
              <Text class={`text-meta text-${toneToken[item.tone]}`}>{item.label}</Text>
            </View>)}
          </View>
        </View>
        <Button icon={si['trash-2']} size="sm" variant="ghost" tone="error" accessibilityLabel={`Remove ${card().label}`}
          testID={'remove-' + props.cardKey} press={() => removing.set(removing() === props.cardKey ? null : props.cardKey)} />
      </View>

      <View class="gap-1.5">
        {mailIds().map(id => <MailRow card={card} id={id} />)}
        {davKeys().map(keyId => <DavRow card={card} keyId={keyId} />)}
      </View>

      {adding()
        ? adding() === 'mail'
          ? <MailServiceForm parentId={parentId()} saved={saved} cancel={() => open.set(null)} />
          : <GroupwareServiceForm kind={adding() as GroupwareKind} parentId={parentId()} saved={saved} cancel={() => open.set(null)} />
        : <View class="flex-row flex-wrap items-center gap-0.5">
          <Text class="mr-1 text-meta text-muted-foreground">Add to this account:</Text>
          {serviceChoices.map(choice => <Button label={choice.label} size="xs" variant="ghost" tone="neutral"
            press={() => open.set({ kind: 'add-service', card: props.cardKey, service: choice.service })} />)}
        </View>}

      {removing() === props.cardKey ? <View testID="account-confirm" class={lookClass("gap-3 rounded-row bg-c-red/8 p-3")}>
        <Text class="text-small text-foreground">
          {'Remove '}<Text class="font-semibold text-foreground-strong">{card().label}</Text>
          {'? Its mail, calendars and contacts disappear from Postroom. Nothing on the server changes, and you can connect it again later.'}
        </Text>
        <View class="flex-row flex-wrap items-center gap-3">
          <Button testID="account-remove-confirm" label="Remove account" tone="error" loading={busy() === `remove:${props.cardKey}`} press={() => void remove(card())} />
          <Button label="Cancel" variant="ghost" tone="neutral" press={() => removing.set(null)} />
        </View>
      </View> : null}
    </View>
  }

  function AddPanel() {
    const value = () => open()
    const provider = () => (value()?.kind === 'new' ? (value() as { provider: ConnectedProvider }).provider : null)
    // A boolean, so a refetched catalogue does not rebuild the open form; the form reads the preset once.
    const presetChosen = computed(() => !!presetOf(provider()))
    return <View testID="account-panel" class={lookClass("gap-3.5 p-4 my-3.5 rounded-card border-[1.5px] border-primary/40")}>
      <View class="flex-row items-center justify-between gap-3">
        <Text class="text-body font-semibold text-foreground-strong">{provider() ? `Connect ${choiceLook(provider()!).label}` : 'What would you like to connect?'}</Text>
        {provider()
          ? <Button label="Back" icon={si['arrow-left']} size="sm" variant="ghost" tone="neutral" press={() => open.set({ kind: 'choose' })} />
          : <Button label="Cancel" size="sm" variant="ghost" tone="neutral" press={() => open.set(null)} />}
      </View>
      {provider() === null
        ? <View class="flex-row flex-wrap gap-2.5">
          {presets.error() && !presets.data() ? <Note class="w-full">Provider presets could not be loaded. Connect with the server details instead.</Note> : null}
          {choices().map(choice => {
            const item = choiceLook(choice)
            return <View role="button" focusable testID={'provider-' + choice} accessibilityLabel={item.label} onPress={() => open.set({ kind: 'new', provider: choice })}
              class={lookClass(focusRing + ' ' + (`gap-1.5 p-3.5 rounded-card border border-border bg-muted/50 hover:border-${toneToken[item.tone]}/55 `
                + (isPhone() ? 'w-full' : 'flex-1 min-w-[180px]')))}>
              <IconTile icon={item.icon} tone={toneToken[item.tone]} size={36} />
              <Text class="text-body font-semibold text-foreground-strong">{item.label}</Text>
              <Text class="text-meta text-muted-foreground">{item.provides}</Text>
            </View>
          })}
        </View>
        : presetChosen()
          ? <PresetAccountForm preset={untracked(() => presetOf(provider()))!} saved={saved} cancel={() => open.set(null)} />
          : provider() === 'imap'
            ? <MailServiceForm bare saved={saved} cancel={() => open.set(null)} />
            : <GroupwareServiceForm bare kind={provider() as GroupwareKind} saved={saved} cancel={() => open.set(null)} />}
    </View>
  }

  const loadError = () => tree.error() && !tree.data()
  return <View testID="settings-section-accounts" class="gap-4">
    {loadError()
      ? <LoadError title="Accounts could not be loaded. Refresh before editing." error={tree.error()} retry={() => void tree.refetch()} />
      : <SettingsGroup title="Accounts" testID="accounts-group">
        {!cards().length && !tree.loading()
          ? <Note class="mt-3">Connect your mail, calendars and contacts. Each account shows what it covers.</Note>
          : null}
        <View class="mt-px">{cardKeys().map((key, i) => <Card cardKey={key} first={() => cardKeys()[0] === key} />)}</View>
        {open() === null || ['edit-mail', 'edit-groupware', 'add-service'].includes(open()!.kind)
          ? <View role="button" focusable testID="account-add" accessibilityLabel={cards().length ? 'Add another account' : 'Add an account'}
            onPress={() => open.set({ kind: 'choose' })}
            class={lookClass(focusRing + ' flex-row items-center justify-between min-h-14 px-4 my-3.5 rounded-card border-[1.5px] border-dashed border-border hover:border-primary/60 ')}>
            <Text class="text-small text-muted-foreground">{cards().length ? 'Add another account' : 'Add an account'}</Text>
            <Icon src={si.plus} size={20} color={tokenColor('primary')} />
          </View>
          : <AddPanel />}
        <Note class="mb-3.5">Passwords are encrypted for your account. Removing an account only removes what Postroom stored.</Note>
      </SettingsGroup>}
  </View>
}
