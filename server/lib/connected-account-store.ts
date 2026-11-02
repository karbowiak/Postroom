import { createError } from 'h3'
import { db } from './db'
import type { ConnectedProvider } from '../../shared/connected-accounts'

export type ConnectedRow = {
  id: number
  provider: ConnectedProvider
  label: string
  position: number
  created_at: number
}
export async function createConnectedAccount(provider: ConnectedProvider, label = '') {
  const now = Date.now()
  const { position } = await db()
    .prepare('SELECT coalesce(max(position)+1,0)::int AS position FROM connected_accounts')
    .one<{ position: number }>()
  return (
    await db()
      .prepare(
        'INSERT INTO connected_accounts(provider,label,position,created_at,updated_at) VALUES(?,?,?,?,?)',
      )
      .run(provider, label, position, now, now)
  ).lastInsertRowid
}
export async function getConnectedAccount(id: number) {
  const row = await db()
    .prepare('SELECT id,provider,label,position,created_at FROM connected_accounts WHERE id=?')
    .get<ConnectedRow>(id)
  if (!row) throw createError({ statusCode: 404, message: 'Account not found.' })
  return row
}
/** The parent a new service joins: the given one, or a new one for this provider. */
export async function connectedAccountFor(id: number | undefined, provider: ConnectedProvider, label = '') {
  return id ? (await getConnectedAccount(id)).id : await createConnectedAccount(provider, label)
}
