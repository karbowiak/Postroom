import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { authDb, digest, type Account, type MailCredentials } from '../../server/lib/accounts'
import { createTestAccount, type TestAccount } from '../../tests/helpers/accounts'
import { closePostgres, initializeScriptDatabase } from './database-runtime'

type RequestOptions = {
  cookie?: string
  method?: string
  body?: unknown
  /** The Origin header; the server's own origin when left out. */
  origin?: string
  redirect?: RequestRedirect
  timeoutMs?: number
}
type McpConnectionOptions = { origin?: string; path?: '/mcp' | '/' }
export type VerificationContext = {
  base: string
  /** A disposable user, removed when the run ends. With no mailbox password it has no mail account. */
  createAccount(label: string, mail?: Partial<MailCredentials>): Promise<TestAccount>
  /** A browser session cookie for the account, valid for ttlMs. */
  issueSession(account: Account, ttlMs: number): Promise<{ token: string; cookie: string }>
  request(path: string, options?: RequestOptions): Promise<Response>
  /** An MCP client with a new token; without scopes the token has the legacy default scopes. */
  connectMcp(account: Account, scopes?: string[], options?: McpConnectionOptions): Promise<Client>
  /** Runs cleanup when the run ends, after the cleanups registered later. */
  defer(cleanup: () => unknown): void
}

/** The dev server the verification scripts talk to. */
export function verificationBaseUrl() {
  return process.env.POSTROOM_TEST_URL || 'http://localhost:3010'
}

/** A request to the server under test, with JSON for a body and the server's origin by default. */
export async function verificationRequest(base: string, path: string, options: RequestOptions = {}) {
  return await fetch(base + path, {
    method: options.method || 'GET',
    headers: {
      Origin: options.origin ?? base,
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: options.redirect,
    signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
  })
}

async function removeVerificationAccount(id: string) {
  const remove = authDb().prepare('DELETE FROM accounts WHERE id=?')
  try {
    await remove.run(id)
  } catch (error) {
    // A final connection-state write can deadlock with the cascading delete.
    // PostgreSQL rolled back the delete. Retry it once in a fresh transaction.
    if (!(error instanceof Error && 'errno' in error && error.errno === '40P01')) throw error
    await remove.run(id)
  }
}

/**
 * Runs a verification against a running server. Each resource the context creates is registered for
 * cleanup as soon as it exists. Cleanup runs in reverse order even when work or another cleanup
 * throws; the first failure of work is the one that propagates.
 */
export async function withVerificationContext<T>(
  base: string,
  work: (context: VerificationContext) => Promise<T>,
): Promise<T> {
  const cleanups: (() => unknown)[] = [closePostgres]
  const defer = (cleanup: () => unknown) => void cleanups.push(cleanup)
  const context: VerificationContext = {
    base,
    defer,
    async createAccount(label, mail = {}) {
      return await createTestAccount(
        {
          host: '127.0.0.1',
          port: 1,
          user: `${label}-${randomUUID()}@example.test`,
          password: '',
          ...mail,
        },
        {
          created: account => defer(() => removeVerificationAccount(account.id)),
        },
      )
    },
    async issueSession(account, ttlMs) {
      const token = randomUUID()
      await authDb()
        .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
        .run(digest(token), account.id, account.email, Date.now() + ttlMs)
      return { token, cookie: `imapmcp_session=${token}` }
    },
    request: async (path, options) => await verificationRequest(base, path, options),
    async connectMcp(account, scopes, { origin, path = '/mcp' } = {}) {
      const token = randomUUID()
      const hash = digest(token)
      await (scopes
        ? authDb()
            .prepare('INSERT INTO api_tokens(token_hash,account_id,created_at,scopes) VALUES(?,?,?,?)')
            .run(hash, account.id, Date.now(), scopes.join(' '))
        : authDb()
            .prepare('INSERT INTO api_tokens(token_hash,account_id,created_at) VALUES(?,?,?)')
            .run(hash, account.id, Date.now()))
      const client = new Client({ name: 'Postroom verification', version: '1' })
      defer(async () => await client.close())
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + path), {
          requestInit: { headers: { Authorization: `Bearer ${token}`, ...(origin && { Origin: origin }) } },
        }),
      )
      return client
    },
  }
  let result: T
  const errors: unknown[] = []
  try {
    await initializeScriptDatabase()
    result = await work(context)
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        errors.push(error)
        console.error('Verification cleanup failed', error)
      }
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Verification cleanup failed')
  return result
}
