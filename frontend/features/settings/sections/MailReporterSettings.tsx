// The receiving server (authentication reporter) of one IMAP account, ported from the reference's
// MailReporterSettings.vue. The reference shows it inside the mail account form (MailServiceForm).
import { effect, signal, untracked, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { dateTime } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Button, Field, Switch, TextField } from '../../../ui/controls'
import { SettingsGroup, SettingsRow, useSettingsAction } from '../kit'

export const senderNoticeText: Record<Schemas['Notice'], string> = {
  'insufficient-mail': 'There is too little recent incoming mail to identify your receiving server.',
  'insufficient-domains': 'Recent incoming mail comes from too few different domains to identify your receiving server.',
  'insufficient-reports': 'Too few recent messages include a report to identify your receiving server.',
  conflicting: 'Recent messages name different receiving servers. Check the server ID in your mail account settings.',
  'confirmation-required': 'Recent mail names a different receiving server. Confirm its ID in your mail account settings.',
  'pin-expired': 'Your confirmed server ID has expired. Confirm it again in your mail account settings.',
  unavailable: 'Receiving server identification is unavailable.',
  'missing-report': 'This message has no authentication report.',
  'different-reporter': 'This message has no matching report from your receiving server.',
  'domain-failed': 'Your receiving server did not authenticate the From domain for this message.',
  'unknown-delivery': 'Postroom could not trace this message to a recent delivery through your Inbox.',
}

type Change = Schemas['Change']

export function MailReporterSettings(props: { mailAccountId: number }) {
  const { api, queries } = useWorkspace()
  const query = queries.query(() => ['settings', 'mail', 'reporter', props.mailAccountId],
    () => api.get('/api/accounts/{id}/reporter', { params: { id: props.mailAccountId } }), { staleTime: 0 })
  const { busy, error, notice, act } = useSettingsAction(() => query.refetch())
  const id = signal('')
  effect(() => {
    const status = query.data()
    untracked(() => id.set(status?.pinnedId || status?.evidence.id || status?.history?.id || ''))
  })
  const summary = () => {
    const status = query.data()
    if (!status) return ''
    if (status.activeId) {
      return status.source === 'manual'
        ? `Confirmed ID ${status.activeId}. Expires ${dateTime(status.pinExpiresAt)}.`
        : `Learned ID ${status.activeId} from new Inbox deliveries.`
    }
    return status.reason ? senderNoticeText[status.reason] : ''
  }
  const save = (body: Change) => act(body.action, async () => {
    await api.put('/api/accounts/{id}/reporter', { params: { id: props.mailAccountId }, body })
    return body.action === 'pin' ? 'Receiving server ID saved.' : undefined
  }, 'Could not save receiving server settings.')

  return <SettingsGroup title="Receiving server" testID="mail-reporter">
    {query.error() || error() ? <View class="pt-3"><Alert tone="error" title={error() || 'Could not load receiving server settings.'} /></View> : null}
    {query.data() ? <>
      <SettingsRow title="Server ID" stacked extra={<View class="gap-0.5">
        <Text class="text-meta text-muted-foreground">{summary()}</Text>
        {query.data()!.checkedAt ? <Text class="text-meta text-muted-foreground">
          {`${query.data()!.evidence.supportingMessages} of ${query.data()!.evidence.messages} recent Inbox deliveries name the leading ID, across ${query.data()!.evidence.supportingDomains} of ${query.data()!.evidence.domains} domains. Checked ${dateTime(query.data()!.checkedAt)}.`}
        </Text> : null}
      </View>} />
      {query.data()!.reason !== 'unavailable' ? <>
        <SettingsRow title="Check recent filed mail" description="Look in Archive and other folders for a suggested server ID.">
          <Switch label="Check recent filed mail" checked={query.data()!.includeHistory} disabled={!!busy()}
            change={enabled => void save({ action: 'history', enabled })} />
        </SettingsRow>
        {query.data()!.history ? <SettingsRow stacked
          title={query.data()!.history!.id ? 'Suggested ID from folder history' : 'Folder history suggests no ID'}
          extra={<Text class="text-meta text-muted-foreground">
            {(query.data()!.history!.id ? query.data()!.history!.id + ' · ' : '') + `${query.data()!.history!.supportingMessages} of ${query.data()!.history!.messages} messages name the leading ID, across ${query.data()!.history!.supportingDomains} of ${query.data()!.history!.domains} domains.`}
          </Text>} /> : null}
        <SettingsRow stacked>
          <Field label="Confirm a receiving server ID" description="Use the ID configured on your receiving server. Confirm that it removes incoming reports that claim this ID.">
            <TextField accessibilityLabel="Confirm a receiving server ID" placeholder="mx.example.com" value={id()}
              change={value => id.set(value.slice(0, 255))} submit={() => { if (id().trim()) void save({ action: 'pin', id: id() }) }} />
          </Field>
          <View class="flex-row flex-wrap gap-2">
            <Button label="Confirm ID" variant="soft" loading={busy() === 'pin'} disabled={!id().trim() || !!busy()} press={() => void save({ action: 'pin', id: id() })} />
            {query.data()!.pinnedId || query.data()!.reason === 'confirmation-required'
              ? <Button label="Reset to automatic" variant="ghost" tone="neutral" loading={busy() === 'reset'} disabled={!!busy()} press={() => void save({ action: 'reset' })} /> : null}
          </View>
          {notice() ? <Text class="text-meta text-muted-foreground">{notice()}</Text> : null}
        </SettingsRow>
      </> : null}
    </> : null}
  </SettingsGroup>
}
