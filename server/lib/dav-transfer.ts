import { createError } from 'h3'
import { db } from './db'
import { davClient, syncDav } from './dav'
import { davCollection, davCreate, davDelete, davObject, type DavKind, type DavObjectRow } from './dav-write'
import {
  accountForObject,
  accountForCollection,
  inObjectScope,
  inCollectionScope,
} from './groupware-accounts'
import { davTarget, davRequest } from './dav-transport'
async function transferDavObjectInScope(
  kind: DavKind,
  id: number,
  etag: string,
  destinationId: number,
  copy: boolean,
) {
  const row = await davObject(id, kind)
  if (!row.etag || row.etag !== etag) {
    throw createError({ statusCode: 409, message: 'Read the current object ETag before moving/copying.' })
  }
  if (row.collection_id === destinationId) {
    throw createError({ statusCode: 400, message: 'Choose a different destination collection.' })
  }
  const target = await davTarget(kind, {
    collectionId: destinationId,
    relativePath: new URL(row.url).pathname.split('/').at(-1)!,
  })
  const result = await davRequest(
    await davTarget(kind, { objectId: id }),
    copy ? 'COPY' : 'MOVE',
    '',
    {
      Destination: target,
      Overwrite: 'F',
      'If-Match': etag,
    },
    kind,
  )
  let synchronization: unknown
  try {
    synchronization = await syncDav()
  } catch {
    synchronization = {
      warning: 'Transfer completed remotely; local synchronization failed. Do not repeat the transfer.',
    }
  }
  return {
    transferred: true,
    copied: copy,
    destinationId,
    destinationUrl: target,
    ...result,
    synchronization,
  }
}

/**
 * Moves an event or contact into another calendar or address book, possibly in another account, and
 * returns its id there.
 */
export async function moveDavObject(kind: DavKind, row: DavObjectRow, collectionId: number) {
  if (!row.etag) {
    throw createError({ statusCode: 409, message: 'Synchronize before moving this; it has no version yet.' })
  }
  const result = await transferDavObject(kind, row.id, row.etag, collectionId, false)
  if ('objectId' in result && typeof result.objectId === 'number') return result.objectId
  const moved = await db()
    .prepare('SELECT id FROM dav_objects WHERE url=?')
    .get<{ id: number }>('destinationUrl' in result ? String(result.destinationUrl) : '')
  if (!moved) {
    throw createError({
      statusCode: 502,
      message: 'It moved, but has not appeared in its new place yet. Refresh in a moment.',
    })
  }
  return moved.id
}
/**
 * Moves or copies an event or contact. Within one account the server does it (MOVE/COPY). Across
 * accounts, which are different logins and often different servers, the item is created in the
 * destination, read back from that server to confirm it exists, and only then removed from the source.
 */
export async function transferDavObject(
  kind: DavKind,
  id: number,
  etag: string,
  destinationId: number,
  copy: boolean,
) {
  const [source, destination] = await Promise.all([accountForObject(id), accountForCollection(destinationId)])
  if (source?.id !== destination?.id) return await transferAcrossAccounts(kind, id, etag, destinationId, copy)
  return await inObjectScope(
    id,
    async () => await transferDavObjectInScope(kind, id, etag, destinationId, copy),
  )
}
async function transferAcrossAccounts(
  kind: DavKind,
  id: number,
  etag: string,
  destinationId: number,
  copy: boolean,
) {
  const row = await davObject(id, kind)
  if (!row.etag || row.etag !== etag) {
    throw createError({ statusCode: 409, message: 'Read the current object ETag before moving/copying.' })
  }
  await davCollection(destinationId, kind)
  const filename = decodeURIComponent(new URL(row.url).pathname.split('/').filter(Boolean).at(-1)!)
  const objectId = await davCreate(kind, destinationId, filename, row.data)
  const created = await davObject(objectId, kind)
  const confirmed = await inCollectionScope(destinationId, async () => {
    const client = await davClient(kind === 'calendar' ? 'caldav' : 'carddav')
    const [remote] =
      kind === 'calendar'
        ? await client.fetchCalendarObjects({
            calendar: { url: created.collection_url },
            objectUrls: [created.url],
          })
        : await client.fetchVCards({
            addressBook: { url: created.collection_url },
            objectUrls: [created.url],
          })
    return typeof remote?.data === 'string' && remote.data.length > 0
  }).catch(() => false)
  if (!confirmed) {
    throw createError({
      statusCode: 502,
      message: 'The destination did not confirm the new copy, so the original was left where it was.',
    })
  }
  if (copy) return { transferred: true, copied: true, destinationId, objectId, acrossAccounts: true }
  try {
    await davDelete(kind, row)
  } catch {
    return {
      transferred: true,
      copied: true,
      destinationId,
      objectId,
      acrossAccounts: true,
      warning: 'The copy exists in the destination, but the original could not be removed. Delete it there.',
    }
  }
  return { transferred: true, copied: false, destinationId, objectId, acrossAccounts: true }
}
