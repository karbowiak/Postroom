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
  'backup.request': 'started a backup',
  'account.email': 'changed their sign-in email',
  'account.password': 'changed their password',
  'account.password-reset': 'reset their password',
  'account.export': 'exported their data',
  'two-step.enable': 'turned on two-step sign-in',
  'two-step.disable': 'turned off two-step sign-in',
  'two-step.recovery-codes': 'replaced their recovery codes',
  'passkey.register': 'added a passkey',
  'passkey.rename': 'renamed a passkey',
  'passkey.delete': 'removed a passkey',
  'mcp.enable': 'turned on MCP access',
  'mcp.disable': 'turned off MCP access',
  'oauth.approve': 'connected an app to MCP',
  'oauth.revoke': 'revoked MCP access',
  'oauth.refresh-reuse': 'had a connected app disconnected: its refresh token was used twice',
  'token.create': 'created a personal MCP token',
  'token.revoke': 'revoked a personal MCP token',
}

export function AuditSection() {
  const { api, queries, now } = useWorkspace()
  const audit = queries.query(() => ['settings', 'admin', 'audit'], () => api.get('/api/admin/audit'), { staleTime: 0 })
  const showAll = signal(false)
  const entries = () => audit.data() ?? []
  return <View testID="settings-section-audit" class="gap-4">
    <SettingsGroup title="Audit log" padded testID="audit-log">
      <Note>Changes to users, invites and sign-up, to passwords, two-step sign-in and passkeys, and to MCP access, tokens and connected apps, newest first.</Note>
      {audit.error() && !audit.data() ? <LoadError error={audit.error()} retry={() => void audit.refetch()} /> : null}
      {entries().length ? <View>
        {(showAll() ? entries() : entries().slice(0, 8)).map((entry, i) => <View testID={'audit-' + entry.id}
          class={'flex-row items-baseline justify-between gap-3 py-2 ' + (i ? 'border-t border-border' : '')}>
          <Text class="flex-1 text-small text-foreground">
            <Text class="font-semibold text-foreground-strong">{entry.actor_email || 'A deleted account'}</Text>
            {' ' + (auditLabels[entry.action] || entry.action)}
            {entry.target_email && entry.target_email !== entry.actor_email && !entry.action.startsWith('account.')
              ? <Text class="font-semibold text-foreground-strong">{' ' + entry.target_email}</Text> : null}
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
