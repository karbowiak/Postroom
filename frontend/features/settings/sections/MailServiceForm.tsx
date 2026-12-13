// Adds a mailbox or edits one: servers, logins and folders. Ported from the reference's
// MailServiceForm.vue. Saves incoming and outgoing mail in one POST /api/accounts or PUT /api/accounts/{id}.
import { computed, signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Signal } from 'nsh'
import type { Schemas } from '../../../api/client'
import type { FolderSummary, MailAccount } from '../../../api/types'
import { useWorkspace } from '../../../state/workspace'
import { Button, Field, Select, Switch, TextField } from '../../../ui/controls'
import { Note, useSettingsAction } from '../kit'
import { mailRoleLabels, mailRoles, parseImapServer } from './accountProviders'
import { MailReporterSettings } from './MailReporterSettings'
import { FormActions, FormCell, FormFeedback, FormGrid, ServiceForm, Subhead } from './formParts'

type Security = 'tls' | 'starttls'
const automatic = '__automatic__'

export function MailServiceForm(props: {
  account?: MailAccount | null
  parentId?: number | null
  folders?: FolderSummary[]
  bare?: boolean
  saved: (message: string) => void
  cancel: () => void
}) {
  const { api, queries } = useWorkspace()
  const account = props.account ?? null
  const editing = !!account
  const imap = account?.imap ?? null
  const savedSmtp = account?.smtp ?? null
  const { busy, error, notice, act } = useSettingsAction()

  const draft = {
    label: signal(account?.label ?? ''),
    email: signal(account?.email ?? ''),
    server: signal(imap ? `${imap.security === 'starttls' ? 'imap://' : ''}${imap.host}:${imap.port}` : ''),
    user: signal(imap?.username ?? ''),
    password: signal(''),
  }
  const newLogin = computed(() => {
    if (!imap || draft.user().trim() !== imap.username) return true
    const parsed = parseImapServer(draft.server())
    return !parsed || parsed.server !== imap.host || parsed.port !== imap.port
  })

  // Sending goes through the mailbox's own login unless it needs a separate one.
  const separateInit = !!savedSmtp && savedSmtp.username !== (imap?.username ?? '')
  const outgoing = {
    host: signal(savedSmtp?.host ?? ''),
    port: signal(savedSmtp ? String(savedSmtp.port) : '465'),
    security: signal<Security>(savedSmtp?.security ?? 'tls'),
    separateLogin: signal(separateInit),
    user: signal(separateInit ? savedSmtp!.username : ''),
    password: signal(''),
  }
  const outgoingChanged = () => {
    if (!savedSmtp) return !!outgoing.host().trim()
    const separate = outgoing.separateLogin()
    const smtpUser = separate ? outgoing.user().trim() : draft.user().trim()
    return outgoing.host().trim() !== savedSmtp.host
      || Number(outgoing.port()) !== savedSmtp.port
      || outgoing.security() !== savedSmtp.security
      || smtpUser !== savedSmtp.username
      || outgoing.password() !== ''
  }

  const folderChoice = Object.fromEntries(mailRoles.map(role => [role, signal<string>(account?.folders?.[role] || automatic)])) as Record<(typeof mailRoles)[number], Signal<string>>
  const folderItems = () => [
    { label: 'Detect from server', value: automatic },
    ...(props.folders ?? []).filter(box => box.selectable).map(box => ({ label: box.path, value: box.path })),
  ]

  function save() {
    return act('save', async () => {
      const parsed = parseImapServer(draft.server())
      if (!parsed) throw new Error('Enter the IMAP server, e.g. imap.example.com.')
      if (!draft.user().trim()) throw new Error('Enter the username.')
      if (newLogin() && !draft.password()) throw new Error(editing ? 'Enter the password for the new mailbox login.' : 'Enter the password or app password.')
      const port = Number(outgoing.port())
      if (outgoing.host().trim() && !(port > 0 && port < 65536)) throw new Error('The outgoing port is between 1 and 65535.')

      const smtpHost = outgoing.host().trim()
      const smtpUser = outgoing.separateLogin() ? outgoing.user().trim() : draft.user().trim()
      const smtpPassword = outgoing.separateLogin() ? outgoing.password() : draft.password()
      const sameSmtpLogin = !!savedSmtp && savedSmtp.host === smtpHost && savedSmtp.port === port
        && savedSmtp.security === outgoing.security() && savedSmtp.username === smtpUser
      if (smtpHost && (!editing || outgoingChanged()) && !smtpPassword && !sameSmtpLogin) {
        throw new Error(outgoing.separateLogin() ? 'Enter the SMTP password.' : 'Enter the mailbox password to change the outgoing server.')
      }

      const body: Schemas['AccountInput'] = {
        type: 'mail',
        label: draft.label().trim() || draft.email().trim() || parsed.server,
        email: draft.email().trim() || draft.user().trim(),
        parentId: props.parentId ?? account?.parentId ?? null,
        imap: {
          host: parsed.server,
          port: parsed.port,
          security: parsed.security,
          username: draft.user().trim(),
          ...(draft.password() ? { password: draft.password() } : {}),
        },
        smtp: smtpHost ? {
          host: smtpHost,
          port,
          security: outgoing.security(),
          username: smtpUser,
          ...(smtpPassword ? { password: smtpPassword } : {}),
        } : null,
        keywordMirroring: account?.keywordMirroring ?? false,
        syncIntervalSeconds: account?.syncIntervalSeconds ?? null,
        ...(editing ? { folders: Object.fromEntries(mailRoles.map(role => [role, folderChoice[role]() === automatic ? null : folderChoice[role]()])) } : {}),
      }
      if (account) await api.put('/api/accounts/{id}', { params: { id: account.id }, body })
      else await api.post('/api/accounts', { body })
      await Promise.all([queries.invalidate(['accounts']), queries.invalidate(['mail']), queries.invalidate(['settings']), queries.invalidate(['status'])])
      props.saved(editing ? 'Mailbox saved' : 'Mailbox connected')
    }, 'Could not save this mailbox.')
  }
  const testSending = () => act('test', async () => {
    await api.post('/api/accounts/{id}/test', { params: { id: account!.id } })
    return 'Incoming and outgoing logins verified. No email was sent.'
  }, 'The server did not accept this login.')

  return <ServiceForm bare={props.bare} testID={editing ? 'mail-form-' + account!.id : 'mail-form-new'}>
    <FormGrid>
      <FormCell><Field label="Name" description="How it appears in the sidebar, e.g. Work.">
        <TextField testID="mail-form-label" accessibilityLabel="Name" value={draft.label()} change={draft.label.set} />
      </Field></FormCell>
      <FormCell><Field label="Email address" description="The address you send from.">
        <TextField testID="mail-form-email" accessibilityLabel="Email address" value={draft.email()} change={draft.email.set} />
      </Field></FormCell>
    </FormGrid>
    <Field label="IMAP server" required description="A hostname, optionally with a port. Use imap:// for STARTTLS on port 143.">
      <TextField testID="mail-form-server" accessibilityLabel="IMAP server" placeholder="imap.example.com" value={draft.server()} change={draft.server.set} />
    </Field>
    <FormGrid>
      <FormCell><Field label="Username" required>
        <TextField testID="mail-form-user" accessibilityLabel="Username" value={draft.user()} change={draft.user.set} />
      </Field></FormCell>
      <FormCell><Field label="Password or app password" required={newLogin()}
        description={editing ? newLogin() ? 'Enter the password for the new mailbox login.' : 'Leave blank to keep the saved password.' : undefined}>
        <TextField testID="mail-form-password" accessibilityLabel="Password or app password" masked value={draft.password()} change={draft.password.set} />
      </Field></FormCell>
    </FormGrid>

    <Subhead label="Outgoing mail" />
    <FormGrid>
      <FormCell><Field label="SMTP server" required={editing} description={editing ? undefined : 'Leave blank to send through the IMAP server.'}>
        <TextField testID="mail-form-smtp" accessibilityLabel="SMTP server" placeholder="smtp.example.com" value={outgoing.host()} change={outgoing.host.set} />
      </Field></FormCell>
      <FormCell><Field label="Port">
        <TextField accessibilityLabel="Port" value={outgoing.port()} change={value => outgoing.port.set(value.replace(/\D/g, ''))} />
      </Field></FormCell>
    </FormGrid>
    <Field label="Security">
      <Select label="Security" value={outgoing.security()} change={value => outgoing.security.set(value as Security)}
        items={[{ label: 'TLS (usually port 465)', value: 'tls' }, { label: 'STARTTLS (usually port 587)', value: 'starttls' }]} />
    </Field>
    <View focusable={false} class="flex-row items-center gap-2" onPress={() => outgoing.separateLogin.set(!outgoing.separateLogin())}>
      <Switch label="Use a different login for sending" checked={outgoing.separateLogin()} change={outgoing.separateLogin.set} />
      <Text importantForAccessibility="no" class="text-small text-foreground">Use a different login for sending</Text>
    </View>
    {outgoing.separateLogin() ? <FormGrid>
      <FormCell><Field label="SMTP username" required>
        <TextField accessibilityLabel="SMTP username" value={outgoing.user()} change={outgoing.user.set} />
      </Field></FormCell>
      <FormCell><Field label="SMTP password" description={editing ? 'Leave blank to keep the saved password for the same server and username.' : undefined}>
        <TextField accessibilityLabel="SMTP password" masked value={outgoing.password()} change={outgoing.password.set} />
      </Field></FormCell>
    </FormGrid> : null}

    {editing ? <>
      <Subhead label="Special folders" />
      <Note>Use the server’s special folders, or choose where each action puts mail.</Note>
      <View class="flex-row flex-wrap gap-x-[22px] gap-y-3">
        {mailRoles.map(role => <View class="min-w-[220px] flex-1">
          <Field label={mailRoleLabels[role]}>
            <Select label={mailRoleLabels[role]} value={folderChoice[role]()} change={folderChoice[role].set} items={folderItems()} />
          </Field>
        </View>)}
      </View>
    </> : null}

    {editing ? <MailReporterSettings mailAccountId={account!.id} /> : null}

    <Note>Postroom checks the incoming login with the server before saving. All connections require verified TLS, and passwords are encrypted for your account.</Note>
    <FormFeedback error={error()} notice={notice()} />
    <FormActions>
      <Button testID="mail-form-save" label={editing ? 'Save mailbox' : 'Connect'} loading={busy() === 'save'} disabled={!!busy()} press={save} />
      {editing ? <Button label="Test sending" variant="outline" tone="neutral" loading={busy() === 'test'} disabled={!!busy()} press={testSending} /> : null}
      <Button label="Cancel" variant="ghost" tone="neutral" press={props.cancel} />
    </FormActions>
  </ServiceForm>
}
