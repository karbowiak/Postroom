import { createError } from 'h3'
import { z } from 'zod'
import { authorizeSchema, issueCode, supportedScopes, validateAuthorization } from './oauth'

const grantedSchema = z.array(z.enum(supportedScopes)).min(1, 'Select at least one permission.')

/** A form post sends one checked permission as a string and several as an array. */
function grantedList(value: unknown) {
  return value === undefined ? [] : [value].flat()
}

/** Grants the checked permissions, which must be among those the client requested, and returns the callback. */
export async function approveAuthorization(body: Record<string, unknown>, accountId: string) {
  const request = await validateAuthorization(body)
  const parsed = grantedSchema.safeParse(grantedList(body.grantedScopes))
  if (!parsed.success) {
    throw createError({ statusCode: 400, message: parsed.error.issues[0]?.message || 'Invalid permissions.' })
  }
  if (parsed.data.some(scope => !request.scope.split(' ').includes(scope))) {
    throw createError({ statusCode: 400, message: 'Cannot grant permissions the client did not request.' })
  }
  return await issueCode({ ...request, scope: [...new Set(parsed.data)].sort().join(' ') }, accountId)
}

const escape = (value: string) => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)

function page(title: string, body: string, head = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}<title>${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color-scheme:light dark}a{font-weight:600}</style>
</head><body>${body}</body></html>`
}

/**
 * The answer to a consent form posted without JavaScript. The page's `form-action 'self'` policy
 * blocks a redirect to the client after a form post, so this same-origin page continues to it.
 */
export function continuePage(redirect: string) {
  const target = escape(redirect)
  const host = escape(new URL(redirect).host)
  return page(
    'Returning to your MCP client',
    `<h1>Access granted</h1><p>Returning you to ${host}…</p><p><a href="${target}">Continue to ${host}</a></p>`,
    `<meta http-equiv="refresh" content="0;url=${target}">`,
  )
}

/** A failed form post explains why and links back to the consent page with the same request. */
export function consentErrorPage(message: string, body: Record<string, unknown>) {
  const query = new URLSearchParams()
  for (const key of Object.keys(authorizeSchema.shape)) {
    if (typeof body[key] === 'string') query.set(key, body[key])
  }
  return page(
    'Could not connect',
    `<h1>Could not connect</h1><p>${escape(message)}</p><p><a href="/oauth/consent?${escape(query.toString())}">Back to the permissions</a></p>`,
  )
}
