// Mcp fixtures: synthetic data in the contract's shapes and the routes that serve it. The MCP page
// and the Settings MCP section both read these: the access switch, the personal token and the
// OAuth grants of connected apps. Turning access on and creating a token need a recent proof of
// identity, as on the server (fixtures/auth.ts).
import type { Schemas } from '../api/client'
import { requireProof } from './auth'
import { FixtureError } from './server/router'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'

const minute = 60_000
const day = 86_400_000

export function seedMcp(now: number) {
  return {
    access: { enabled: true } as Schemas['Access'],
    personalToken: {
      createdAt: now - 12 * day - 95 * minute,
      lastUsedAt: now - 3 * 60 * minute,
      scopes: ['mail.read', 'mail.write'],
    } as Schemas['TokenMetadata'] | null,
    grants: [
      {
        id: 'grant-research', name: 'Research Assistant', redirectHost: 'assistant.example',
        scopes: ['mail.read', 'calendar.write'], createdAt: now - 21 * day, expiresAt: now + 69 * day, lastUsedAt: now - 40 * minute,
      },
      {
        id: 'grant-notes', name: 'Notes Helper', redirectHost: 'notes.example.test',
        scopes: ['mail.read'], createdAt: now - 4 * day, expiresAt: now + 86 * day, lastUsedAt: null,
      },
    ] as Schemas['Grant'][],
    /** Counts issued tokens, so each one differs. */
    issued: 0,
  }
}

/** The scopes a personal token gets: mail.read always, the rest as the options ask. Sending includes mail changes. */
export function tokenScopes(options: Partial<Schemas['IssueOptions']> | null | undefined) {
  const scopes = ['mail.read']
  if (options?.write || options?.send) scopes.push('mail.write')
  if (options?.send) scopes.push('mail.send')
  if (options?.calendarWrite) scopes.push('calendar.write')
  if (options?.contactsWrite) scopes.push('contacts.write')
  return scopes
}

export function mcpRoutes(store: FixtureStore): Routes {
  const mcp = store.mcp
  return {
    'GET /api/mcp/access': () => mcp.access,
    'PATCH /api/mcp/access': ({ body }) => {
      if (body.enabled && !mcp.access.enabled) requireProof(store)
      mcp.access = { enabled: Boolean(body.enabled) }
      return mcp.access
    },
    'GET /api/mcp/token': () => ({ personalToken: mcp.personalToken }),
    'POST /api/mcp/token': ({ body }) => {
      requireProof(store)
      const scopes = tokenScopes(body)
      mcp.issued += 1
      mcp.personalToken = { createdAt: store.now, lastUsedAt: null, scopes }
      return { token: `prt_synthetic_${String(mcp.issued).padStart(2, '0')}_7f3a9c21d4e8b6051a2f`, scopes }
    },
    'DELETE /api/mcp/token': () => {
      const revoked = mcp.personalToken !== null
      mcp.personalToken = null
      return { revoked }
    },
    'GET /api/mcp/grants': () => ({ grants: mcp.grants }),
    'DELETE /api/mcp/grants/{id}': ({ params }) => {
      const index = mcp.grants.findIndex(grant => grant.id === params.id)
      if (index < 0) throw new FixtureError(404, 'Connected app not found')
      mcp.grants.splice(index, 1)
      return { revoked: true }
    },
  }
}
