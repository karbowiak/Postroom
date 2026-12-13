// The MCP settings pieces of the reference: McpAccessSetting.vue (the access switch),
// PersonalToken.vue and McpSettings.vue's connected apps (OAuth grants), over state/mcp.ts. The MCP
// page shows the first two; Settings → MCP access (features/settings/sections/McpSection.tsx) all three.
import { View } from 'nsh'
import { Text } from '../../ui/text'
import { dateTime } from '../../data/format'
import { tokenPermissions } from '../../data/mcp'
import { useWorkspace } from '../../state/workspace'
import { Alert, Button, Checkbox, Field, ReadonlyTextField, Switch } from '../../ui/controls'
import { ConfirmModal } from '../../ui/Modal'
import copyIcon from '../../assets/icons/copy.svg'
import { FactRow } from '../../ui/dashboard'
import { focusRing } from '../../ui/theme'

/** "MCP access" with its one switch, saved as it changes. */
export function McpAccessSetting() {
  const { mcp } = useWorkspace()
  return <View testID="mcp-access" class="gap-0">
    <View class="flex-row items-center gap-3 pt-0.5">
      <Text role="header" class="flex-1 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">MCP access</Text>
      {mcp.accessSaving() ? <Text class="text-meta text-muted-foreground">Saving…</Text> : null}
    </View>
    <FactRow first title="Allow MCP clients"
      description="Turn off access for all MCP clients. Existing tokens resume when you turn access back on.">
      <Switch testID="mcp-access-switch" label="MCP access" checked={mcp.access.data()?.enabled ?? false}
        disabled={!mcp.access.data()} change={value => void mcp.setAccess(value)} />
    </FactRow>
    {mcp.access.error() ? <Alert tone="error" title="MCP access could not be loaded." /> : null}
    {mcp.accessError() ? <Alert tone="error" title={mcp.accessError()} /> : null}
  </View>
}

/** A checkbox with its label and description; the whole row toggles it. */
function PermissionOption(props: { label: string; description: string; checked: boolean; change: (value: boolean) => void }) {
  // The row is the checkbox (one Tab stop, named and described); the box inside only draws it.
  return <View role="checkbox" focusable accessibilityLabel={props.label} accessibilityDescription={props.description} accessibilityState={{ checked: props.checked }}
    onPress={() => props.change(!props.checked)} class={focusRing + ' flex-row items-start gap-2.5 py-1 rounded-[6px]'}>
    <View class="pt-0.5"><Checkbox decorative checked={props.checked} change={props.change} /></View>
    <View class="flex-1 gap-0.5">
      <Text class="text-small font-medium text-foreground-strong">{props.label}</Text>
      <Text class="text-small text-muted-foreground">{props.description}</Text>
    </View>
  </View>
}

/** The personal bearer token for local clients: status, permissions, create or replace, copy once, revoke. */
export function PersonalToken() {
  const { mcp } = useWorkspace()
  const active = () => mcp.token.data()?.personalToken ?? null
  const busy = () => mcp.issuing() || mcp.revoking()
  return <View testID="personal-token">
    {mcp.token.error()
      ? <FactRow first title="Token status could not be loaded" description="Try again to see if you have a personal token.">
        <Button label="Try again" variant="ghost" tone="neutral" press={() => void mcp.token.refetch()} />
      </FactRow>
      : active()
        ? <FactRow first testID="token-active" title="Personal token active" lines={[
          active()!.scopes.join(', '),
          'Created ' + dateTime(active()!.createdAt),
          active()!.lastUsedAt != null ? 'Last used ' + dateTime(active()!.lastUsedAt!) : 'No recorded use',
        ]}>
          <Button label="Revoke" variant="ghost" tone="neutral" accessibilityLabel="Revoke personal token" disabled={busy()}
            press={() => { mcp.tokenError.set(''); mcp.confirmRevoke.set(true) }} />
        </FactRow>
        : mcp.token.data()
          ? <FactRow first testID="token-none" title="No personal token" description="Create a token below to connect a client that uses a Bearer credential." />
          : <FactRow first title="Loading token status…" /> }

    {mcp.token.data() && !mcp.token.error() ? <>
      <FactRow stacked title="Token permissions" description="A token can read your mail, calendars and contacts. Choose any additional permissions.">
        <View class="gap-1">
          {tokenPermissions.map(option => <PermissionOption label={option.label} description={option.description}
            checked={mcp.permissions()[option.key]} change={value => mcp.permissions.set({ ...mcp.permissions(), [option.key]: value })} />)}
        </View>
      </FactRow>
      <View class="flex-row flex-wrap items-center gap-x-3 gap-y-2 mb-2">
        <Button testID="token-create" label={active() ? 'Replace token' : 'Create token'} variant="soft" loading={mcp.issuing()} disabled={busy()}
          press={() => void mcp.createToken()} />
        {active() ? <Text class="text-small text-muted-foreground">Replacing the token ends access for clients using it.</Text> : null}
      </View>
    </> : null}

    {mcp.revealed() ? <View class="flex-row flex-wrap items-end gap-x-3 gap-y-2 mt-4 mb-2">
      <Field label="Copy this token now" description="It is shown only once. Store it in your MCP client's secret configuration." class="flex-1 min-w-[240px]">
        <ReadonlyTextField testID="token-value" value={mcp.revealed()} accessibilityLabel="Personal token" />
      </Field>
      <Button icon={copyIcon} label={mcp.tokenCopied() ? 'Copied' : 'Copy token'} variant="ghost" press={() => void mcp.copyToken()} class="mb-6" />
    </View> : null}
    {mcp.tokenError() && !mcp.confirmRevoke() ? <Alert tone="error" title={mcp.tokenError()} /> : null}

    <ConfirmModal open={mcp.confirmRevoke()} close={() => mcp.confirmRevoke.set(false)} busy={busy()} testID="token-revoke-dialog"
      title="Revoke personal token?" description="Every client using this token will lose access. Create a new token to connect those clients again."
      confirmTestID="token-revoke-confirm" label="Revoke token" error={mcp.tokenError()} confirm={() => void mcp.revokeToken()} />
  </View>
}

/** Connected apps: each OAuth grant with its host, scopes and dates, and a revoke. */
export function ConnectedApps() {
  const { mcp, navigate } = useWorkspace()
  const grants = () => mcp.grants.data()?.grants ?? []
  return <View testID="connected-apps">
    {mcp.grants.error()
      ? <FactRow first title="Connected apps could not be loaded" description="Try again to see which apps have access.">
        <Button label="Try again" variant="ghost" tone="neutral" press={() => void mcp.grants.refetch()} />
      </FactRow>
        : mcp.grants.data() && !grants().length
          ? <FactRow first title="No connected apps" description="Connect an MCP client with OAuth to see it here.">
            <Button label="Setup guide" variant="ghost" tone="neutral" press={() => navigate({ view: 'mcp' })} />
          </FactRow>
          : !mcp.grants.data()
            ? <FactRow first title="Loading connected apps…" />
            : grants().map((grant, index) => <FactRow first={index === 0} testID={'grant-' + grant.id} title={grant.name} lines={[
          grant.redirectHost || 'Redirect host unknown',
          grant.scopes.join(', '),
          'Connected ' + dateTime(grant.createdAt),
          grant.lastUsedAt != null ? 'Last used ' + dateTime(grant.lastUsedAt) : 'No recorded use',
          'Expires ' + dateTime(grant.expiresAt),
        ]}>
          <Button label="Revoke" variant="ghost" tone="neutral" accessibilityLabel={`Revoke access for ${grant.name}`} disabled={mcp.revokingGrant()}
            press={() => { mcp.grantError.set(''); mcp.grantToRevoke.set(grant) }} />
        </FactRow>)}
    <ConfirmModal open={mcp.grantToRevoke() !== null} close={() => mcp.grantToRevoke.set(null)} busy={mcp.revokingGrant()} testID="grant-revoke-dialog"
      title="Revoke app access?" description={`${mcp.grantToRevoke()?.name ?? 'This app'} will lose access. To connect again, approve a new connection in the app.`}
      confirmTestID="grant-revoke-confirm" label="Revoke access" error={mcp.grantError()} confirm={() => void mcp.revokeGrant()} />
  </View>
}
