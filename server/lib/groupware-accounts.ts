import { connectedAccountFor } from './connected-account-store'
import type { ConnectedProvider } from '../../shared/connected-accounts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createError } from 'h3'
import { databaseAccountId } from './postgres'
import { digest } from './accounts'
import { openSecret, sealSecret } from './secret-box'
import { db, transaction } from './db'
import { rememberSecret } from './secret-redaction'
import { reservedTestUrl } from './reserved-hosts'
import type { GroupwareConnection } from '../../shared/connections'
import type { GroupwareAccountKind } from '../../shared/groupware'

/**
 * A user's groupware accounts: Nextcloud (calendars and contacts), CalDAV (calendars) or CardDAV
 * (contacts). The kind is fixed once an account exists. Every synchronized collection belongs to the
 * account that provides it.
 *
 * DAV code runs inside one account's scope (`withGroupwareAccount`), resolved from the collection or
 * object it touches, so the lower-level helpers keep asking for "the" connection and get the right one.
 */
export type GroupwareAccount = {
  id: number
  kind: GroupwareAccountKind
  label: string
  url: string
  user: string
  password: string
  syncMinutes: number | null
  createdAt: number
  updatedAt: number
  syncRequestedAt: number | null
  syncedAt: number | null
  error: string | null
}
type Row = {
  id: number
  kind: GroupwareAccountKind
  label: string
  url: string
  username: string
  secret: string
  sync_minutes: number | null
  created_at: number
  updated_at: number
  sync_requested_at: number | null
  synced_at: number | null
  error: string | null
}
export const servesCalendar = (kind: GroupwareAccountKind) => kind !== 'carddav'
export const servesContacts = (kind: GroupwareAccountKind) => kind !== 'caldav'

const scope = new AsyncLocalStorage<GroupwareAccount>()
export const scopedGroupwareAccount = () => scope.getStore()
export function withGroupwareAccount<T>(account: GroupwareAccount, work: () => Promise<T>) {
  const current = scope.getStore()
  if (current && current.id !== account.id) {
    throw createError({ statusCode: 400, message: 'This works within one groupware account at a time.' })
  }
  return current ? work() : scope.run(account, work)
}

// The database's account (request, worker or default), which the secrets are sealed for.
const accountId = () => databaseAccountId()!
async function decode(row: Row): Promise<GroupwareAccount> {
  const password = await openSecret(accountId(), `groupware:${row.id}`, row.secret)
  rememberSecret(password)
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    url: row.url,
    user: row.username,
    password,
    syncMinutes: row.sync_minutes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    syncRequestedAt: row.sync_requested_at,
    syncedAt: row.synced_at,
    error: row.error,
  }
}
const columns =
  'id,kind,label,url,username,secret,sync_minutes,created_at,updated_at,sync_requested_at,synced_at,error'

export async function listGroupwareAccounts() {
  const rows = await db()
    .prepare(`SELECT ${columns} FROM groupware_accounts ORDER BY created_at,id`)
    .all<Row>()
  return await Promise.all(rows.map(decode))
}
// Status and tool discovery summarize enabled providers without selecting credentials.
export async function groupwareConnection(knownServices?: Pick<GroupwareAccount, 'kind'>[]) {
  const services =
    knownServices ??
    (await db().prepare('SELECT DISTINCT kind FROM groupware_accounts').all<Pick<GroupwareAccount, 'kind'>>())
  if (!services.length) return null
  return {
    provider: services.some(service => service.kind === 'nextcloud')
      ? ('nextcloud' as const)
      : ('generic' as const),
  }
}
export async function getGroupwareAccount(id: number) {
  const row = await db().prepare(`SELECT ${columns} FROM groupware_accounts WHERE id=?`).get<Row>(id)
  if (!row) throw createError({ statusCode: 404, message: 'Groupware account not found.' })
  return await decode(row)
}
export async function accountForCollection(collectionId: number) {
  const row = await db()
    .prepare('SELECT connection_id FROM dav_collections WHERE id=?')
    .get<{ connection_id: number }>(collectionId)
  // Unknown collections fall through, so the caller reports them in its own words.
  if (!row) return null
  return await getGroupwareAccount(row.connection_id)
}
export async function accountForObject(objectId: number) {
  const row = await db()
    .prepare('SELECT collection_id FROM dav_objects WHERE id=?')
    .get<{ collection_id: number }>(objectId)
  return row ? await accountForCollection(row.collection_id) : null
}
export async function inCollectionScope<T>(collectionId: number, work: () => Promise<T>) {
  const account = await accountForCollection(collectionId)
  return account ? await withGroupwareAccount(account, work) : await work()
}
export async function inObjectScope<T>(objectId: number, work: () => Promise<T>) {
  const account = await accountForObject(objectId)
  return account ? await withGroupwareAccount(account, work) : await work()
}
/** Runs in the given account, or the current scope, or the only account that offers `need`. */
export async function inAccountScope<T>(
  id: number | undefined,
  need: 'calendar' | 'contacts' | 'nextcloud',
  work: () => Promise<T>,
) {
  if (id) return await withGroupwareAccount(await getGroupwareAccount(id), work)
  if (scope.getStore()) return await work()
  const fits = (await listGroupwareAccounts()).filter(account =>
    need === 'nextcloud'
      ? account.kind === 'nextcloud'
      : need === 'calendar'
        ? servesCalendar(account.kind)
        : servesContacts(account.kind),
  )
  if (!fits.length) {
    throw createError({
      statusCode: 409,
      message:
        need === 'nextcloud'
          ? 'This feature requires a Nextcloud account in Settings → Accounts.'
          : `Add a ${need === 'calendar' ? 'calendar' : 'contacts'} account in Settings → Accounts first.`,
    })
  }
  if (fits.length > 1) {
    throw createError({
      statusCode: 400,
      message: 'Several groupware accounts fit; choose one by its account id.',
    })
  }
  return await withGroupwareAccount(fits[0]!, work)
}

/** The DAV credentials for one groupware account. */
export function asConnection(account: GroupwareAccount): GroupwareConnection {
  const dav = { url: account.url, user: account.user, password: account.password }
  if (account.kind === 'nextcloud') return { provider: 'nextcloud', nextcloud: dav }
  return {
    provider: 'generic',
    caldav: account.kind === 'caldav' ? dav : null,
    carddav: account.kind === 'carddav' ? dav : null,
  }
}
/** Changes when the account's server, login or password change, or when it is removed. */
export async function accountFingerprint(id: number) {
  const row = await db()
    .prepare('SELECT kind,url,username,secret FROM groupware_accounts WHERE id=?')
    .get<{ kind: string; url: string; username: string; secret: string }>(id)
  return row ? digest(JSON.stringify(row)) : 'gone'
}

export async function createGroupwareAccount(input: {
  provider?: ConnectedProvider
  connectedAccountId?: number
  kind: GroupwareAccountKind
  label: string
  url: string
  user: string
  password: string
  syncMinutes: number | null
}) {
  return await transaction(async () => {
    const now = Date.now()
    if (
      await db()
        .prepare('SELECT 1 AS found FROM groupware_accounts WHERE kind=? AND url=? AND username=?')
        .get(input.kind, input.url, input.user)
    ) {
      throw createError({ statusCode: 409, message: 'This account is already connected.' })
    }
    const result = await db()
      .prepare(
        `INSERT INTO groupware_accounts(kind,label,url,username,secret,sync_minutes,created_at,updated_at,sync_requested_at,connected_account_id)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.kind,
        input.label,
        input.url,
        input.user,
        '',
        input.syncMinutes,
        now,
        now,
        now,
        await connectedAccountFor(input.connectedAccountId, input.provider ?? input.kind, input.label),
      )
    // The password is bound to the row, so it is sealed once the row has its id.
    const id = result.lastInsertRowid
    await db()
      .prepare('UPDATE groupware_accounts SET secret=? WHERE id=?')
      .run(await sealSecret(accountId(), `groupware:${id}`, input.password), id)
    return await getGroupwareAccount(id)
  })
}
/**
 * Saves changes. A different server or login means different collections, so the old ones (and
 * their cached events and contacts) are removed and the account syncs from scratch.
 */
export async function updateGroupwareAccount(
  account: GroupwareAccount,
  change: { label: string; url: string; user: string; password: string; syncMinutes: number | null },
) {
  return await transaction(async () => {
    await db().prepare('SELECT id FROM groupware_accounts WHERE id=? FOR UPDATE').get(account.id)
    const current = await getGroupwareAccount(account.id)
    if (
      current.url !== account.url ||
      current.user !== account.user ||
      current.password !== account.password
    ) {
      throw createError({
        statusCode: 409,
        message: 'The service login changed during verification. Reopen its settings.',
      })
    }
    const moved = change.url !== account.url || change.user !== account.user
    await db()
      .prepare(
        `UPDATE groupware_accounts SET label=?,url=?,username=?,secret=?,sync_minutes=?,updated_at=?,
      sync_requested_at=CASE WHEN ? THEN ? ELSE sync_requested_at END,error=CASE WHEN ? THEN NULL ELSE error END
    WHERE id=?`,
      )
      .run(
        change.label,
        change.url,
        change.user,
        await sealSecret(accountId(), `groupware:${account.id}`, change.password),
        change.syncMinutes,
        Date.now(),
        moved || change.password !== account.password,
        Date.now(),
        moved,
        account.id,
      )
    if (moved) await db().prepare('DELETE FROM dav_collections WHERE connection_id=?').run(account.id)
    return await getGroupwareAccount(account.id)
  })
}
export async function deleteGroupwareAccount(id: number) {
  return (await db().prepare('DELETE FROM groupware_accounts WHERE id=?').run(id)).changes
}
/** Asks for a sync on the next queue run: one account, or all of them. */
export async function requestGroupwareSync(id?: number) {
  await db()
    .prepare(`UPDATE groupware_accounts SET sync_requested_at=? ${id ? 'WHERE id=?' : ''}`)
    .run(Date.now(), ...(id ? [id] : []))
}
/**
 * Accounts to sync now: requested, never synced, or past their interval (or the default one).
 * A fixture service on a reserved test host never syncs on schedule.
 */
export function syncDue(account: GroupwareAccount, defaultMinutes: number, now = Date.now()) {
  if (reservedTestUrl(account.url)) return false
  if (!account.syncedAt) return true
  if (account.syncRequestedAt && account.syncRequestedAt > account.syncedAt) return true
  const minutes = account.syncMinutes ?? defaultMinutes
  return minutes > 0 && now - account.syncedAt >= minutes * 60_000
}
export async function markGroupwareSynced(id: number, error: string | null) {
  await db()
    .prepare(
      'UPDATE groupware_accounts SET synced_at=CASE WHEN ? THEN synced_at ELSE ? END,error=? WHERE id=?',
    )
    .run(!!error, Date.now(), error, id)
}
