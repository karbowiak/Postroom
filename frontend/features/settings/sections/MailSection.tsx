// Mail settings, ported from the reference's MailSettings.vue, MailPrivacySettings.vue and
// MailPublicKeySettings.vue: reading (the mark-as-read delay and tag mirroring per account), composing (undo send window and
// signature, autosaved), external content senders and OpenPGP public keys.
import { computed, signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { accountHost, mailAccounts } from '../../../data/accounts'
import { loadFailed } from '../../../state/query'
import { useWorkspace } from '../../../state/workspace'
import { sharedKeys } from '../../../state/shared'
import { Alert, Button, Field, Select, Switch, TextField } from '../../../ui/controls'
import { ConfirmModal } from '../../../ui/Modal'
import { si } from '../icons'
import { LoadError, SettingsGroup, SettingsRow, useAutosave, useSettingsAction } from '../kit'
import { lookClass } from '../../../ui/look'

type Compose = Pick<Schemas['ComposeSettings'], 'sendDelay' | 'signature'>
type Mirroring = Record<number, boolean>
interface Reading { markReadDelay: number | null; mirror: Mirroring }

const NEVER = '-1'
const readDelays = [0, 3, 5, 10, 30]
const delayLabel = (seconds: number) => seconds === 0 ? 'Immediately' : `After ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`

/** Reading: when an open message counts as read, and whether tags are mirrored to each mail server as IMAP keywords. */
function ReadingGroup() {
  const { api, queries, shared } = useWorkspace()
  const accounts = shared.accounts()
  const mailList = () => mailAccounts(accounts.data() ?? [])
  const mirroring = queries.query(() => ['settings', 'mail', 'mirroring'], () => api.get('/api/tags/mirroring'))
  // The same entry Mail reads the reading delay from (state/shared.ts).
  const delay = shared.reading()
  const source = computed<Reading | null>(() => {
    const list = mirroring.data()
    const saved = delay.data()
    return list && saved
      ? { markReadDelay: saved.markReadDelay ?? null, mirror: Object.fromEntries(list.map(item => [item.mailAccountId, item.enabled])) }
      : null
  })
  const reading = useAutosave(source, {
    save: async value => {
      if (source()?.markReadDelay !== value.markReadDelay) {
        const saved = await api.patch('/api/configuration/mail/reading', { body: { markReadDelay: value.markReadDelay } as Schemas['ReadingPatch'] })
        queries.setData(sharedKeys.reading, () => saved)
      }
      for (const [id, enabled] of Object.entries(value.mirror)) {
        if (source()?.mirror[Number(id)] === enabled) continue
        await api.put('/api/tags/mirroring/{id}', { params: { id: Number(id) }, body: { enabled } })
      }
      await queries.invalidate(['settings', 'mail', 'mirroring'])
    },
    fallback: 'Could not save reading settings.',
  })
  const many = () => mailList().length > 1
  const delayItems = () => {
    const current = reading.draft()?.markReadDelay
    return [...new Set([...readDelays, ...(current == null ? [] : [current])])].sort((a, b) => a - b)
      .map(seconds => ({ value: String(seconds), label: delayLabel(seconds) }))
      .concat({ value: NEVER, label: 'Never automatically' })
  }
  const failed = () => (mirroring.error() && !mirroring.data()) || (delay.error() && !delay.data())
  const mirror = (id: number) => !!reading.draft()?.mirror[id]
  const setMirror = (id: number, enabled: boolean) => {
    const current = reading.draft()
    if (current) reading.change({ mirror: { ...current.mirror, [id]: enabled } })
  }
  return <SettingsGroup title="Reading" autosave={reading} testID="mail-reading">
    {failed()
      ? <SettingsRow description="Reading settings could not be loaded."><Button label="Retry" variant="soft" tone="neutral" press={() => { void mirroring.refetch(); void delay.refetch() }} /></SettingsRow>
      : <>
        <SettingsRow title="Mark a message as read"
          description="Only while its content is open in the active window. Marking it unread keeps it unread until you reopen it.">
          <Select testID="mark-read-delay" label="Mark a message as read" class="w-[320px] max-w-full"
            value={reading.draft() ? reading.draft()!.markReadDelay === null ? NEVER : String(reading.draft()!.markReadDelay) : null}
            items={delayItems()}
            change={value => reading.change({ markReadDelay: value === NEVER ? null : Number(value) })} />
        </SettingsRow>
        {(mailList()).map(account => <SettingsRow
          title={many() ? `Mirror ${account.label} tags as IMAP keywords` : 'Mirror tags as IMAP keywords'}
          description="Accepted tags appear in other mail clients. Changes to known Postroom keywords sync back here; AI suggestions stay local."
          toggle={() => setMirror(account.id, !mirror(account.id))}>
          <Switch testID={'mirror-' + account.id} label={`Mirror ${account.label} tags as IMAP keywords`} checked={mirror(account.id)}
            disabled={!reading.draft()} change={enabled => setMirror(account.id, enabled)} />
        </SettingsRow>)}
        {accounts.data() && mailList().length === 0 ? <SettingsRow description="Connect a mail account to mirror tags." /> : null}
      </>}
  </SettingsGroup>
}

/** Composing: the undo send window and the signature, saved as they change. */
function ComposingGroup() {
  const { api, queries, shared } = useWorkspace()
  const compose = shared.compose()
  const source = computed<Compose | null>(() => {
    const value = compose.data()
    return value ? { sendDelay: value.sendDelay, signature: value.signature } : null
  })
  const composing = useAutosave(source, {
    save: async value => {
      const saved = await api.patch('/api/configuration/mail/compose', { body: value as Schemas['UpdateComposeSettings'] })
      queries.setData(sharedKeys.compose, () => saved)
      return { sendDelay: saved.sendDelay, signature: saved.signature }
    },
    validate: value => value.signature.length > 10_000 ? { signature: 'Use at most 10,000 characters.' } : {},
    delay: 1000,
    fallback: 'Could not save composing settings.',
  })
  const delays = [0, 5, 10, 20, 30]
  const composeFailed = loadFailed(compose)
  return <>
    {composeFailed()
      ? <LoadError title="Mail settings could not be loaded. Refresh before editing." error={compose.error()} retry={() => void compose.refetch()} />
      : <SettingsGroup title="Composing" autosave={composing} testID="mail-composing">
        <SettingsRow title="Undo send window" description="Mail stays in the Outbox until this delay expires.">
          <Select testID="send-delay" label="Undo send window" class="w-[320px] max-w-full"
            value={composing.draft() ? String(composing.draft()!.sendDelay) : null}
            items={[...new Set([...delays, composing.draft()?.sendDelay ?? 0])].sort((a, b) => a - b)
              .map(value => ({ value: String(value), label: value ? `${value} seconds` : 'Send immediately' }))}
            change={value => composing.change({ sendDelay: Number(value) })} />
        </SettingsRow>
        <SettingsRow stacked title="Signature" description="Added to the end of each new message." error={composing.errors().signature}>
          <TextField multiline testID="signature" accessibilityLabel="Signature" placeholder="Your signature"
            value={composing.draft()?.signature ?? ''} disabled={!composing.draft()}
            change={signature => composing.edit({ signature })} />
        </SettingsRow>
      </SettingsGroup>}
  </>
}

/** External content: the exact sender addresses that may load remote content. */
function PrivacyGroup() {
  const { api, queries } = useWorkspace()
  const query = queries.query(() => ['settings', 'mail', 'rendering'], () => api.get('/api/allowed-senders'))
  const { busy, error, act } = useSettingsAction(() => query.refetch())
  const remove = (address: string) => act(address, () => api.delete('/api/allowed-senders', { body: { address } }), 'Could not remove this sender. Try again.')
  return <SettingsGroup title="External content" padded testID="mail-privacy">
    <Text class="text-small text-muted-foreground leading-[1.6]">
      These exact sender addresses can load external content for recent Inbox deliveries with a domain authenticated by your receiving server. The permission follows those messages when you file them.
    </Text>
    {query.error() || error() ? <Alert tone="error" title={error() || 'Sender preferences could not be loaded.'} /> : null}
    {query.data()?.senders.length
      ? <View>
        {query.data()!.senders.map(sender => <View testID={'sender-' + sender.address} class="flex-row items-center justify-between gap-3 py-2.5 border-b border-border">
          <Text class="flex-1 min-w-0 text-small text-foreground-strong">{sender.address}</Text>
          <Button label="Remove" variant="ghost" tone="neutral" loading={busy() === sender.address} press={() => void remove(sender.address)} />
        </View>)}
      </View>
      : query.error() || !query.data() ? null : <Text class="text-small text-muted-foreground">No senders are always allowed.</Text>}
  </SettingsGroup>
}

/** OpenPGP public keys per mail account, to check signed parts of received mail. */
function PublicKeysGroup() {
  const { api, queries, shared } = useWorkspace()
  const accounts = shared.accounts()
  const mailList = () => mailAccounts(accounts.data() ?? [])
  const choices = () => mailList().map(account => ({ label: account.label || account.email || accountHost(account), value: String(account.id) }))
  const picked = signal<number | null>(null)
  const mailAccountId = () => picked() ?? mailList()[0]?.id ?? null
  const keys = queries.query(() => mailAccountId() ? ['settings', 'mail', 'openpgp', mailAccountId()] : false,
    () => api.get('/api/accounts/{id}/public-keys', { params: { id: mailAccountId()! } }))
  const { act, error, notice, busy } = useSettingsAction(() => keys.refetch())
  // Memos, so a reload (each mail sync changes the accounts) does not rebuild the form being filled in.
  const accountsState = computed(() => accounts.error() && !accounts.data() ? 'failed' : accounts.data() && !choices().length ? 'none' : 'ready')
  const keysState = computed(() => keys.error() && !keys.data() ? 'failed' : keys.loading() ? 'loading' : !keys.data()?.keys.length ? 'empty' : 'ready')
  const keysLoaded = computed(() => !!keys.data())

  const importing = signal(false)
  const armor = signal('')
  const email = signal('')
  const editing = signal('')
  const addresses = signal('')
  const removing = signal<Schemas['PublicKeyView'] | null>(null)
  function resetForm() {
    importing.set(false)
    armor.set(''); email.set(''); editing.set(''); addresses.set('')
  }
  function choose(id: number) {
    picked.set(id)
    resetForm()
    notice.set(''); error.set('')
  }
  const add = () => act('import', async () => {
    if (!email().trim() || !armor().trim()) throw new Error('Enter the email address and the armored key.')
    await api.post('/api/accounts/{id}/public-keys', { params: { id: mailAccountId()! }, body: { armor: armor(), email: email().trim() } })
    resetForm()
    return 'Public key imported.'
  }, 'Could not import the public key.')
  function edit(key: Schemas['PublicKeyView']) {
    resetForm()
    editing.set(key.fingerprint)
    addresses.set(key.emails.join('\n'))
  }
  const save = () => act('edit', async () => {
    await api.put('/api/accounts/{id}/public-keys/{fingerprint}', {
      params: { id: mailAccountId()!, fingerprint: editing() },
      body: { emails: addresses().split('\n').map(address => address.trim()).filter(Boolean) },
    })
    resetForm()
    return 'Linked addresses saved.'
  }, 'Could not save the linked addresses.')
  const remove = () => {
    const key = removing()
    if (!key) return
    removing.set(null)
    return act('remove', async () => {
      await api.delete('/api/accounts/{id}/public-keys/{fingerprint}', { params: { id: mailAccountId()!, fingerprint: key.fingerprint } })
      resetForm()
      return 'Public key removed.'
    }, 'Could not remove the public key.')
  }

  return <>
    <SettingsGroup title="OpenPGP public keys" description="Use a sender’s public key to check signed parts of received mail." testID="mail-openpgp">
      {accountsState() === 'failed' ? <SettingsRow description="Could not load your mail accounts." />
        : accountsState() === 'none' ? <SettingsRow description="Connect a mail account to import public keys." />
          : <>
            <SettingsRow title="Mail account">
              <Select testID="openpgp-account" label="Mail account" class="w-[320px] max-w-full" value={mailAccountId() ? String(mailAccountId()) : null}
                items={choices()} change={value => choose(Number(value))} />
            </SettingsRow>
            {keysState() === 'failed'
              ? <SettingsRow description="Could not load public keys for this mail account.">
                <Button label="Retry" variant="soft" tone="neutral" press={() => void keys.refetch()} />
              </SettingsRow>
              : keysState() === 'loading' ? <SettingsRow><View accessibilityLabel="Loading public keys" class={lookClass("h-6 w-full rounded-control bg-muted animate-pulse motion-reduce:animate-none")} /></SettingsRow>
                : keysState() === 'empty' ? <SettingsRow description="No public keys imported." /> : null}
            {(keys.data()?.keys ?? []).map(key => <SettingsRow stacked testID={'openpgp-' + key.fingerprint.slice(-8)}
              extra={<View class="gap-0.5">
                <Text class="text-body font-semibold text-foreground-strong">{key.emails.join(', ')}</Text>
                <Text class="text-meta text-muted-foreground font-mono">{key.fingerprint}</Text>
              </View>}>
              {editing() === key.fingerprint
                ? <View class="gap-2">
                  <Field label="Linked email addresses" description="Enter one address per line.">
                    <TextField multiline accessibilityLabel="Linked email addresses" value={addresses()} change={value => addresses.set(value)} />
                  </Field>
                  <View class="flex-row flex-wrap gap-2">
                    <Button label="Save addresses" loading={busy() === 'edit'} press={() => void save()} />
                    <Button label="Cancel" variant="ghost" tone="neutral" disabled={!!busy()} press={resetForm} />
                  </View>
                </View>
                : <View class="flex-row flex-wrap gap-2">
                  <Button label="Edit addresses" variant="soft" tone="neutral" disabled={!!busy()} press={() => edit(key)} />
                  <Button label="Remove key" variant="ghost" tone="neutral" disabled={!!busy()} press={() => removing.set(key)} />
                </View>}
            </SettingsRow>)}
            {keysLoaded() ? <SettingsRow stacked>
              {importing()
                ? <View class="gap-2">
                  <Field label="Email address to link">
                    <TextField testID="openpgp-email" accessibilityLabel="Email address to link" value={email()} change={value => email.set(value.slice(0, 254))} />
                  </Field>
                  <Field label="Armored public key" description="Compare the fingerprint with the signer through a channel you already trust.">
                    <TextField multiline testID="openpgp-armor" accessibilityLabel="Armored public key" class="font-mono" value={armor()} change={value => armor.set(value)} />
                  </Field>
                  <View class="flex-row flex-wrap gap-2">
                    <Button testID="openpgp-import" label="Import key" loading={busy() === 'import'} press={() => void add()} />
                    <Button label="Cancel" variant="ghost" tone="neutral" disabled={!!busy()} press={resetForm} />
                  </View>
                </View>
                : <View class="flex-row">
                  <Button testID="openpgp-start" label="Import public key" icon={si.plus} variant="soft" tone="neutral" disabled={!!busy()}
                    press={() => { resetForm(); importing.set(true) }} />
                </View>}
              {error() ? <Text role="alert" class="text-meta text-c-red">{error()}</Text>
                : notice() ? <Text class="text-meta text-muted-foreground">{notice()}</Text> : null}
            </SettingsRow> : null}
          </>}
    </SettingsGroup>
    <ConfirmModal open={!!removing()} close={() => removing.set(null)} title="Remove public key?"
      description="Signatures made with this key will show an unknown signer on the next check."
      label="Remove key" confirm={() => void remove()} />
  </>
}

export function MailSection() {
  return <View testID="settings-section-mail" class="gap-4">
    <ReadingGroup />
    <ComposingGroup />
    <PrivacyGroup />
    <PublicKeysGroup />
  </View>
}

