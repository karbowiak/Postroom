import { placeQuery } from '../../shared/event-location'
import type { MailHighlight } from '../../shared/mail-highlight'
import { cachedEventPlaces } from './event-places'
import { cardMap, mapImageId } from './mail-card-maps'
import { extractDocumentHighlight } from './mail-card-mime'
import { cardImageSchemaReady, mailCardPhotos } from './mail-card-photos'
import { mailHighlights } from './mail-card-store'

function mapLocation(highlight?: MailHighlight) {
  if (highlight?.kind === 'event' || highlight?.kind === 'reservation') return highlight.location
}

/** Project only image identifiers. Reads never touch IMAP, Nominatim or the tile service. */
export async function mailCardHighlights(ids: number[]) {
  const highlights = await mailHighlights(ids)
  if (!ids.length || !(await cardImageSchemaReady())) return highlights
  const locations = [...highlights.values()].flatMap(highlight => mapLocation(highlight) ?? [])
  const [photos, places] = await Promise.all([mailCardPhotos(ids), cachedEventPlaces(locations)])
  for (const [id, assets] of photos) {
    const highlight = highlights.get(id) ?? extractDocumentHighlight(JSON.parse(assets.attachments))
    if (highlight) highlights.set(id, { ...highlight, photos: assets.photos })
  }
  for (const [id, highlight] of highlights) {
    if (highlight.kind !== 'event' && highlight.kind !== 'reservation') continue
    const place = highlight.location && places.get(placeQuery(highlight.location))
    if (place) highlights.set(id, { ...highlight, mapImageId: mapImageId(place) })
  }
  return highlights
}

export async function mailCardMap(messageId: number, imageId: string) {
  if (!(await cardImageSchemaReady())) return
  const location = mapLocation((await mailHighlights([messageId])).get(messageId))
  if (!location) return
  const place = (await cachedEventPlaces([location])).get(placeQuery(location))
  if (place && mapImageId(place) === imageId) return await cardMap(place, imageId)
}
