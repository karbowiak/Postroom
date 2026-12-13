// Audit log: the reference's AuditLogSettings, newest first, eight at a time.
import { signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import { dateTime, relativeTime } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { Button } from '../../../ui/controls'
import { tip } from '../../../ui/tooltip'
import { LoadError, Note, SettingsGroup } from '../kit'

const auditLabels: Record<string, string> = {
  'user.role': 'changed the role of',
  'user.disable': 'disabled',
  'user.enable': 'enabled',
  'user.delete': 'deleted',
  'user.reset-link': 'created a password reset link for',
  'invite.create': 'created an invite',
  'invite.revoke': 'revoked an invite',
  'signup.change': 'changed sign-up',
  'account.email': 'changed their sign-in email',
  'account.password-reset': 'reset their password',
  'oauth.revoke': 'revoked MCP access',
  'oauth.refresh-reuse': 'had a connected app disconnected: its refresh token was used twice',
  'token.revoke': 'revoked a personal MCP token',
}

export function AuditSection() {
  const { api, queries, now } = useWorkspace()
  const audit = queries.query(() => ['settings', 'admin', 'audit'], () => api.get('/api/admin/audit'), { staleTime: 0 })
  const showAll = signal(false)
  const entries = () => audit.data() ?? []
  return <View testID="settings-section-audit" class="gap-4">
    <SettingsGroup title="Audit log" padded testID="audit-log">
      <Note>Changes to users, invites, sign-up and MCP access, newest first.</Note>
      {audit.error() && !audit.data() ? <LoadError error={audit.error()} retry={() => void audit.refetch()} /> : null}
      {entries().length ? <View>
        {(showAll() ? entries() : entries().slice(0, 8)).map((entry, i) => <View testID={'audit-' + entry.id}
          class={'flex-row items-baseline justify-between gap-3 py-2 ' + (i ? 'border-t border-border' : '')}>
          <Text class="flex-1 text-small text-foreground">
            <Text class="font-semibold text-foreground-strong">{entry.actor_email || 'A deleted account'}</Text>
            {' ' + (auditLabels[entry.action] || entry.action)}
            {entry.target_email && !entry.action.startsWith('account.') ? <Text class="font-semibold text-foreground-strong">{' ' + entry.target_email}</Text> : null}
            {entry.detail ? <Text class="text-muted-foreground">{' · ' + entry.detail}</Text> : null}
          </Text>
          <Text class="shrink-0 text-meta text-muted-foreground" tooltip={tip(dateTime(entry.created_at))}>{relativeTime(entry.created_at, now())}</Text>
        </View>)}
      </View> : audit.data() ? <Note>Nothing recorded yet.</Note> : null}
      {entries().length > 8 ? <View class="flex-row">
        <Button testID="audit-toggle" label={showAll() ? 'Show fewer' : `Show all ${entries().length}`} variant="link" tone="neutral" size="sm" press={() => showAll.set(!showAll())} />
      </View> : null}
    </SettingsGroup>
  </View>
}
