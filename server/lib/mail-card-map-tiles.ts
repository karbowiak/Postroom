import { accountContext } from './account-context'
import { db, transaction } from './db'
import { publicUrl } from './config'
import { createRateLimiter } from './event-places'
import { staticPng } from './mail-card-image-codec'
import { rasterImageType } from './mail-render/media'
import pkg from '../../package.json'

const origin = 'https://tile.openstreetmap.org'
export const osmZoom = 14
export const osmTileSize = 256
const tileBytes = 256 * 1024
const maxTiles = 1024
const dayMs = 86_400_000
const slot = createRateLimiter(1000, 3)
let cooldown = 0
let currentDay = 0
let requests = 0

type Tile = { image: Buffer; expires_at: number; etag: string | null; last_modified: string | null }

function expiry(headers: Headers, now: number) {
  const control = headers.get('cache-control') ?? ''
  if (/\b(?:no-cache|no-store)\b/i.test(control)) return now
  const maxAge = /\bmax-age=(\d+)\b/i.exec(control)?.[1]
  const age = Number(headers.get('age'))
  const until = now + 1000 * (Number(maxAge) - (Number.isSafeInteger(age) ? age : 0))
  if (maxAge && Number.isSafeInteger(until)) return until
  const expires = Date.parse(headers.get('expires') ?? '')
  return Number.isFinite(expires) ? expires : now + 7 * dayMs
}

function retryAt(value: string | null, now: number) {
  if (value && /^\d+$/.test(value)) return now + 1000 * Number(value)
  const date = Date.parse(value ?? '')
  return Number.isFinite(date) ? Math.max(date, now + 60_000) : now + 30 * 60_000
}

async function tileRequest(tile: string, cached: Tile | null) {
  if (Date.now() < cooldown || !(await slot()) || Date.now() < cooldown) return
  const day = Math.floor(Date.now() / dayMs)
  if (day !== currentDay) {
    currentDay = day
    requests = 0
  }
  if (requests >= 200) return
  requests++
  const headers = new Headers({
    'User-Agent': `Postroom/${pkg.version} (+https://github.com/karbowiak/Postroom)`,
    Referer: `${publicUrl}/`,
    Accept: 'image/png',
  })
  if (cached?.etag) headers.set('If-None-Match', cached.etag)
  if (cached?.last_modified) headers.set('If-Modified-Since', cached.last_modified)
  const response = await fetch(`${origin}/${tile}.png`, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(3500),
  })
  if ([403, 429, 503].includes(response.status)) {
    cooldown = retryAt(response.headers.get('retry-after'), Date.now())
  }
  return response
}

async function readTile(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    if (Number(response.headers.get('content-length')) > tileBytes) return
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      bytes += next.value.byteLength
      if (bytes > tileBytes) return
      chunks.push(next.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const image = Buffer.concat(chunks, bytes)
  if (rasterImageType(image) !== 'image/png' || image.length < 24 || !staticPng(image)) return
  if (image.readUInt32BE(16) === osmTileSize && image.readUInt32BE(20) === osmTileSize) return image
}

async function saveTile(tile: string, value: Tile) {
  await transaction(async () => {
    await db()
      .prepare("SELECT pg_advisory_xact_lock(hashtextextended('card-map-tiles:' || app.current_account(),0))")
      .get()
    // Keep stale validators until we need room. A fresh tile is never evicted to make room.
    await db()
      .prepare(
        `DELETE FROM mail_card_map_tiles WHERE tile=(
        SELECT tile FROM mail_card_map_tiles WHERE expires_at<?
        ORDER BY expires_at LIMIT 1
      ) AND NOT EXISTS(SELECT 1 FROM mail_card_map_tiles WHERE tile=?)
        AND (SELECT count(*) FROM mail_card_map_tiles)>=?`,
      )
      .run(Date.now(), tile, maxTiles)
    await db()
      .prepare(
        `INSERT INTO mail_card_map_tiles(tile,image,expires_at,etag,last_modified)
         SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mail_card_map_tiles WHERE tile=?)
          OR (SELECT count(*) FROM mail_card_map_tiles)<?
         ON CONFLICT(account_id,tile) DO UPDATE SET image=excluded.image,expires_at=excluded.expires_at,
           etag=excluded.etag,last_modified=excluded.last_modified`,
      )
      .run(tile, value.image, value.expires_at, value.etag, value.last_modified, tile, maxTiles)
  })
}

async function loadTile(tile: string) {
  const cached = await db()
    .prepare('SELECT image,expires_at,etag,last_modified FROM mail_card_map_tiles WHERE tile=?')
    .get<Tile>(tile)
  if (cached && cached.expires_at > Date.now()) return cached
  if (!cached) {
    const full = await db()
      .prepare('SELECT count(*) FILTER (WHERE expires_at>=?)>=? AS full FROM mail_card_map_tiles')
      .get<{ full: boolean }>(Date.now(), maxTiles)
    if (full?.full) return
  }
  const response = await tileRequest(tile, cached)
  if (!response) return
  const image = response.status === 304 ? cached?.image : response.ok ? await readTile(response) : undefined
  if (!image) {
    await response.body?.cancel().catch(() => {})
    return
  }
  const value = {
    image,
    expires_at: expiry(response.headers, Date.now()),
    etag: response.headers.get('etag')?.slice(0, 256) ?? cached?.etag ?? null,
    last_modified: response.headers.get('last-modified')?.slice(0, 128) ?? cached?.last_modified ?? null,
  }
  if (/\bno-store\b/i.test(response.headers.get('cache-control') ?? '')) {
    await db().prepare('DELETE FROM mail_card_map_tiles WHERE tile=?').run(tile)
  } else {
    await saveTile(tile, value)
  }
  return value
}

const pendingTiles = new Map<string, ReturnType<typeof loadTile>>()

/** Revalidates a stale tile with the origin. Fresh tiles are reused across places in this account. */
export async function osmTile(x: number, y: number) {
  const tile = `${osmZoom}/${x}/${y}`
  const key = `${accountContext().accountId}:${tile}`
  const pending = pendingTiles.get(key)
  if (pending) return await pending
  const request = loadTile(tile).finally(() => pendingTiles.delete(key))
  pendingTiles.set(key, request)
  return await request
}
