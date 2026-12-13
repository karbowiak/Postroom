// Mcp state: the access switch, the personal token and connected apps (OAuth grants), and the
// endpoint and readiness the MCP page shows. Settings → MCP access uses the same state.
import { signal } from 'nsh'
import type { Schemas } from '../api/client'
import { accessStatus, mcpEndpoint } from '../data/mcp'
import type { TokenPermission } from '../data/mcp'
import { settingsSection } from '../data/settings'
import type { WorkspaceCore } from './core'

const authLabels: Record<string, string> = { oauth2_pkce: 'OAuth 2.0 with PKCE', personal_bearer_token: 'Personal bearer token' }
const transportLabels: Record<string, string> = { streamable_http: 'Streamable HTTP' }

export function createMcpState(core: WorkspaceCore) {
  const { api, queries, toasts } = core
  // The same entry as the workspace's status query.
  const status = core.shared.status()
  /** The MCP queries load while the MCP page or Settings → MCP access is on screen. */
  const onMcp = () => core.view() === 'mcp' || (core.view() === 'settings' && settingsSection(core.route().entityId).value === 'mcp')
  const access = queries.query(() => onMcp() ? ['mcp', 'access'] : false, () => api.get('/api/mcp/access'))
  const token = queries.query(() => onMcp() ? ['mcp', 'token'] : false, () => api.get('/api/mcp/token'), { staleTime: 0 })
  const grants = queries.query(() => onMcp() ? ['mcp', 'grants'] : false, () => api.get('/api/mcp/grants'), { staleTime: 0 })

  /**
   * The endpoint GET /api/status reports. Fixture data shows the example `<backend origin>/mcp`
   * (data/mcp.ts); the real backend shows nothing until it reports one.
   */
  const endpoint = () => status.data()?.mcp.url || (core.mode === 'fixtures' ? mcpEndpoint() : '')
  /** Access from its own setting once loaded (it changes with the switch), else from the status. */
  const enabled = () => access.data()?.enabled ?? status.data()?.mcp.enabled
  /** Ready, Access off or Unavailable. Ready needs access on and the backend answering. */
  const readiness = () => accessStatus(enabled(), Boolean(status.data()) && !access.error())
  const transport = () => { const t = status.data()?.mcp.transport; return t ? transportLabels[t] ?? t : 'Streamable HTTP' }
  const authentication = () => {
    const list = status.data()?.mcp.authentication
    return list ? list.filter(item => item !== 'personal_bearer_token').map(item => authLabels[item] ?? item).join(', ') || 'Personal bearer token only' : 'OAuth 2.0 with PKCE'
  }

  const copy = (text: string, success: string, failure: string) => toasts.copyText(text, success, { title: failure, tone: 'warning' })

  // The access switch saves as it changes, as the reference's autosave does.
  const accessSaving = signal(false)
  const accessError = signal('')
  const saveAccess = queries.mutation((value: Schemas['Access']) => api.patch('/api/mcp/access', { body: value }), {
    invalidates: () => [['status']],
  })
  async function setAccess(value: boolean) {
    const previous = access.data()
    queries.setData<Schemas['Access']>(['mcp', 'access'], () => ({ enabled: value }))
    accessSaving.set(true)
    accessError.set('')
    try {
      const saved = await saveAccess.run({ enabled: value })
      queries.setData<Schemas['Access']>(['mcp', 'access'], () => saved)
    } catch {
      queries.setData<Schemas['Access']>(['mcp', 'access'], () => previous)
      accessError.set('Could not change MCP access. Try again.')
    } finally {
      accessSaving.set(false)
    }
  }

  // Personal token: permissions to issue with, the token shown once, revoke confirmation.
  const permissions = signal<Record<TokenPermission, boolean>>({ write: false, send: false, calendarWrite: false, contactsWrite: false })
  const revealed = signal('')
  const tokenCopied = signal(false)
  const tokenError = signal('')
  const confirmRevoke = signal(false)
  const issue = queries.mutation(() => api.post('/api/mcp/token', { body: permissions() }), { invalidates: () => [['mcp', 'token'], ['status']] })
  const revoke = queries.mutation(() => api.delete('/api/mcp/token'), { invalidates: () => [['mcp', 'token'], ['status']] })
  async function createToken() {
    tokenError.set('')
    try {
      const result = await issue.run(undefined)
      tokenCopied.set(false)
      revealed.set(result.token)
    } catch {
      tokenError.set('Could not create an access token. Try again.')
    }
  }
  async function revokeToken() {
    tokenError.set('')
    try {
      await revoke.run(undefined)
      revealed.set('')
      confirmRevoke.set(false)
    } catch {
      tokenError.set('Could not revoke the personal token. Try again.')
    }
  }
  async function copyToken() {
    tokenCopied.set(await copy(revealed(), 'Token copied', 'Select and copy the token from the field.'))
  }

  // Connected apps.
  const grantToRevoke = signal<Schemas['Grant'] | null>(null)
  const grantError = signal('')
  const revokeGrantMutation = queries.mutation((id: string) => api.delete('/api/mcp/grants/{id}', { params: { id } }), {
    invalidates: () => [['mcp', 'grants']],
  })
  async function revokeGrant() {
    const grant = grantToRevoke()
    if (!grant) return
    grantError.set('')
    try {
      await revokeGrantMutation.run(grant.id)
      grantToRevoke.set(null)
      toasts.notify({ title: `${grant.name} disconnected`, tone: 'success' })
    } catch {
      grantError.set('Could not revoke access. Try again.')
    }
  }

  return {
    status, access, token, grants,
    endpoint, enabled, readiness, transport, authentication,
    copyEndpoint: () => copy(endpoint(), 'MCP endpoint copied', 'Copy the endpoint from the field'),
    accessSaving, accessError, setAccess,
    permissions, revealed, tokenCopied, tokenError, confirmRevoke, issuing: issue.pending, revoking: revoke.pending,
    createToken, revokeToken, copyToken,
    grantToRevoke, grantError, revokingGrant: revokeGrantMutation.pending, revokeGrant,
  }
}

export type McpState = ReturnType<typeof createMcpState>
