import sharp, { type OverlayOptions } from 'sharp'
import type { GeocodedPlace } from '../../shared/event-location'
import { accountContext } from './account-context'
import { db, hash, withLease } from './db'
import { osmMapCredit } from './mail-card-map-credit'
import { osmTile, osmTileSize, osmZoom } from './mail-card-map-tiles'

const width = 256
const height = 144
const maxBytes = 128 * 1024
type Place = { query: string; place: GeocodedPlace }

export function mapImageId({ query, place }: Place) {
  return hash(JSON.stringify([1, query, place.lat, place.lon]))
}

function mapTiles(place: GeocodedPlace) {
  const tiles = 2 ** osmZoom
  const world = tiles * osmTileSize
  const radians = (Math.max(-85.05112878, Math.min(85.05112878, place.lat)) * Math.PI) / 180
  const left = Math.round(((place.lon + 180) / 360) * world - width / 2)
  const y = ((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * world
  const top = Math.round(Math.max(0, Math.min(world - height, y - height / 2)))
  const pieces = []
  for (let tx = Math.floor(left / osmTileSize); tx * osmTileSize < left + width; tx++) {
    for (let ty = Math.floor(top / osmTileSize); ty * osmTileSize < top + height; ty++) {
      const x0 = Math.max(left, tx * osmTileSize)
      const y0 = Math.max(top, ty * osmTileSize)
      pieces.push({
        x: (tx + tiles) % tiles,
        y: ty,
        left: x0 - left,
        top: y0 - top,
        crop: {
          left: x0 - tx * osmTileSize,
          top: y0 - ty * osmTileSize,
          width: Math.min(left + width, (tx + 1) * osmTileSize) - x0,
          height: Math.min(top + height, (ty + 1) * osmTileSize) - y0,
        },
      })
    }
  }
  return { pieces, pinY: Math.round(y - top) }
}

// Only this program-owned SVG reaches the compositor.
function mapPin(pinY: number) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <path d="M128 ${pinY} l-6 -9 a7 7 0 1 1 12 0 z" fill="#174976" stroke="white" stroke-width="1.5"/>
  </svg>`)
}

async function renderMap(place: GeocodedPlace) {
  const { pieces, pinY } = mapTiles(place)
  const layers: OverlayOptions[] = []
  let expiresAt = Infinity
  for (const { x, y, left, top, crop } of pieces) {
    const tile = await osmTile(x, y)
    if (!tile) return
    const input = await sharp(tile.image, { limitInputPixels: osmTileSize ** 2, failOn: 'warning' })
      .extract(crop)
      .png()
      .toBuffer()
    layers.push({ input, left, top })
    expiresAt = Math.min(expiresAt, tile.expires_at)
  }
  layers.push({ input: mapPin(pinY) }, { input: osmMapCredit, left: 0, top: height - 18 })
  const image = await sharp({ create: { width, height, channels: 3, background: '#ecede9' } })
    .composite(layers)
    .webp({ quality: 84 })
    .toBuffer()
  if (image.length <= maxBytes) return { image, expiresAt }
}

async function cachedMap(query: string, id: string) {
  return (
    await db()
      .prepare('SELECT image FROM mail_card_maps WHERE query=? AND image_id=? AND expires_at>?')
      .get<{ image: Buffer }>(query, id, Date.now())
  )?.image
}

async function renderAndCacheMap({ query, place }: Place, id: string) {
  const existing = await cachedMap(query, id)
  if (existing) return existing
  const map = await renderMap(place)
  if (!map) return
  if (map.expiresAt > Date.now()) {
    await db()
      .prepare(
        `WITH saved AS (
           INSERT INTO mail_card_maps (query,image_id,image,expires_at) VALUES(?,?,?,?)
           ON CONFLICT(account_id,query) DO UPDATE SET image_id=excluded.image_id,
             image=excluded.image,expires_at=excluded.expires_at RETURNING query
         ), excess AS (
           SELECT query FROM mail_card_maps WHERE query<>? ORDER BY expires_at DESC,query OFFSET 255
         )
         DELETE FROM mail_card_maps m USING excess WHERE m.query=excess.query`,
      )
      .run(query, id, map.image, map.expiresAt, query)
  }
  return map.image
}

const rendering = new Map<string, Promise<Buffer | undefined>>()

/** Only the image route calls this, after matching the image to a visible event or reservation. */
export async function cardMap(place: Place, id: string) {
  const existing = await cachedMap(place.query, id)
  if (existing) return existing
  const key = `${accountContext().accountId}:${id}`
  const pending = rendering.get(key)
  if (pending) return await pending
  if (rendering.size >= 3) return
  const work = withLease(`card-map:${id}`, () => renderAndCacheMap(place, id))
    .then(image => (Buffer.isBuffer(image) ? image : undefined))
    .catch(() => undefined)
    .finally(() => rendering.delete(key))
  rendering.set(key, work)
  return await work
}
