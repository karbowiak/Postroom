import { createError } from 'h3'
import { accountContext } from './account-context'
import { publicUrl } from './config'
export const readScopes = ['mail.read', 'calendar.read', 'contacts.read'] as const
export const supportedScopes = [
  ...readScopes,
  'mail.write',
  'mail.send',
  'calendar.write',
  'contacts.write',
] as const
export type McpScope = (typeof supportedScopes)[number]
export function normalizeScopes(value: string | undefined) {
  const scopes = [
    ...new Set((value === undefined ? readScopes.join(' ') : value).split(/\s+/).filter(Boolean)),
  ]
  if (!scopes.length) throw createError({ statusCode: 400, message: 'Select at least one permission.' })
  if (scopes.some(scope => !supportedScopes.includes(scope as McpScope))) {
    throw createError({ statusCode: 400, message: 'Unsupported scope' })
  }
  return scopes.sort().join(' ')
}
export function requireMcpScope(scope: McpScope) {
  if (!accountContext().mcpScopes?.includes(scope)) {
    throw createError({
      statusCode: 403,
      message: `This MCP credential needs ${scope}. Reconnect with the requested permission.`,
    })
  }
}
export function mcpScopeDenied(scope: McpScope) {
  const granted = accountContext().mcpScopes || []
  if (granted.includes(scope)) return null
  const requested = normalizeScopes(
    [...granted.filter(value => supportedScopes.includes(value as McpScope)), scope].join(' '),
  )
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: `This connection needs ${scope}. Reauthorize with that permission to continue.`,
      },
    ],
    _meta: {
      'mcp/www_authenticate': [
        `Bearer error="insufficient_scope", error_description="Additional permission is required", resource_metadata="${publicUrl}/.well-known/oauth-protected-resource", scope="${requested}"`,
      ],
    },
  }
}
