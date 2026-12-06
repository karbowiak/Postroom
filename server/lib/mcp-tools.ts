import { mcpScopeDenied, type McpScope } from './mcp-scopes'
import { toolResult } from './mcp-results'
import { safeError } from './db'
import { mcpViewUri, type McpView } from '../../shared/mcp-views'

export function toolHints(
  scope: McpScope,
  destructive = false,
  idempotent = true,
  openWorld = false,
  view?: McpView,
) {
  const readOnly = scope.endsWith('.read')
  const ui = readOnly ? view && { resourceUri: mcpViewUri(view) } : { visibility: ['model'] }
  return {
    group: scope.split('.')[0],
    tags: [readOnly ? 'read' : 'write'],
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: destructive,
      idempotentHint: idempotent,
      openWorldHint: openWorld,
    },
    _meta: {
      securitySchemes: [{ type: 'oauth2', scopes: [scope] }],
      ...(ui ? { ui } : {}),
    },
  }
}
export async function scopedResult<T extends Record<string, unknown>>(
  scope: McpScope,
  work: () => T | Promise<T>,
) {
  const denied = mcpScopeDenied(scope)
  if (denied) return denied
  try {
    return toolResult(await work())
  } catch (error: unknown) {
    const status =
      (
        error as {
          statusCode?: number
        } | null
      )?.statusCode || 500
    return {
      isError: true,
      ...toolResult({
        error: safeError(error),
        status,
        retry:
          status === 409
            ? 'Read the item again and obtain fresh approval before retrying.'
            : 'Inspect the error and current state before retrying.',
      }),
    }
  }
}
