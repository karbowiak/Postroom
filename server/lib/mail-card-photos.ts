import { createHash } from 'node:crypto'
import type { ParsedMail } from 'mailparser'
import { z } from 'zod'
import type { MailCardPhotos } from '../../shared/mail-highlight'
import { syncedInline } from './attachment-inline'
import { db, transaction } from './db'
import { cardEligibility, cardInbox } from './mail-card-store'
import { cardPhoto, decodeCardPhotos, photoInputBytes, photoTypes } from './mail-card-image-codec'

const revision = 1
const perCopy = 3
const maxAge = 90 * 86_400_000
export const photoQuota = 64 * 1024 * 1024
let schemaReady = false
export async function cardImageSchemaReady() {
  schemaReady ||= !!(await db()
    .prepare("SELECT 1 WHERE to_regclass('app.mail_card_thumbnails') IS NOT NULL")
    .get())
  return schemaReady
}

const photoMetadata = z.object({
  index: z.int().nonnegative(),
  filename: z.string(),
  contentType: z.string(),
  size: z.int().positive().max(photoInputBytes),
  inline: z.literal(false),
})
type PhotoMetadata = z.infer<typeof photoMetadata>

function photoParts(attachments: string) {
  const parsed: unknown = JSON.parse(attachments)
  if (!Array.isArray(parsed)) return []
  return (parsed as unknown[])
    .flatMap(value => {
      const { data } = photoMetadata.safeParse(value)
      const contentType = data?.contentType.split(';')[0]?.trim().toLowerCase()
      return data && contentType && photoTypes.has(contentType) ? [{ ...data, contentType }] : []
    })
    .sort((a, b) => a.index - b.index)
}

type Copy = { attachments: string; mailbox_id: number; uid: number }
async function photoCopy(messageId: number, lock = false) {
  const eligible = await cardEligibility()
  return await db()
    .prepare(
      `SELECT m.attachments,m.mailbox_id,m.uid FROM messages m
      JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
      WHERE m.id=? AND ${cardInbox} AND ${eligible.sql} ${lock ? 'FOR UPDATE OF m' : ''}`,
    )
    .get<Copy>(messageId, ...eligible.params)
}

type Derivative = NonNullable<Awaited<ReturnType<typeof cardPhoto>>> & { part: number; digest: string }

async function derivePhotos(parsed: ParsedMail, parts: PhotoMetadata[], signal: AbortSignal) {
  const photos: Derivative[] = []
  for (const part of parts) {
    if (signal.aborted) break
    const file = parsed.attachments[part.index]
    if (!file || syncedInline(file, parsed.html) || file.content.length !== part.size) continue
    const photo = await cardPhoto(file.content, part.contentType)
    if (photo) {
      photos.push({
        ...photo,
        part: part.index,
        digest: createHash('sha256').update(file.content).digest('hex'),
      })
    }
  }
  return photos
}

async function storePhotos(messageId: number, copy: Copy, photos: Derivative[]) {
  await transaction(async () => {
    // Serialize the quota across concurrent syncs of several connected accounts.
    await db()
      .prepare("SELECT pg_advisory_xact_lock(hashtextextended('card-photos:' || app.current_account(),0))")
      .get()
    const current = await photoCopy(messageId, true)
    if (
      !current ||
      current.mailbox_id !== copy.mailbox_id ||
      current.uid !== copy.uid ||
      current.attachments !== copy.attachments
    ) {
      return
    }
    await db().prepare('DELETE FROM mail_card_thumbnails WHERE message_id=?').run(messageId)
    for (const { part, digest, width, height, image } of photos) {
      await db()
        .prepare(
          `INSERT INTO mail_card_thumbnails
           (message_id,part_index,revision,input_digest,width,height,mime_type,image,created_at)
           VALUES(?,?,?,?,?,?,'image/webp',?,?)`,
        )
        .run(messageId, part, revision, digest, width, height, image, Date.now())
    }
    await db()
      .prepare(
        `DELETE FROM mail_card_thumbnails t USING (
          SELECT message_id,part_index,revision,created_at,
           sum(byte_count) OVER (ORDER BY created_at DESC,message_id DESC,part_index,revision DESC) AS bytes
          FROM mail_card_thumbnails
        ) aged WHERE t.message_id=aged.message_id AND t.part_index=aged.part_index
         AND t.revision=aged.revision AND (aged.bytes>? OR aged.created_at<? OR aged.revision<>?)`,
      )
      .run(photoQuota, Date.now() - maxAge, revision)
  })
}

/** Only called with attachment bytes that ordinary sync already parsed. */
export async function captureMailCardPhotos(messageId: number, parsed: ParsedMail) {
  if (!parsed.attachments.length || !(await cardImageSchemaReady())) return
  const copy = await photoCopy(messageId)
  if (!copy) return
  const parts = photoParts(copy.attachments).slice(0, perCopy)
  if (!parts.length) return
  const photos = await decodeCardPhotos(signal => derivePhotos(parsed, parts, signal))
  if (photos) await storePhotos(messageId, copy, photos)
}

function photoId(part: number, digest: string) {
  return `${part}-${digest.slice(0, 16)}`
}

const currentPhotos = `t.revision=${revision} AND t.created_at>=?`

export async function mailCardPhotos(ids: number[]) {
  const photos = new Map<number, { photos: MailCardPhotos; attachments: string }>()
  if (!ids.length || !(await cardImageSchemaReady())) return photos
  const eligible = await cardEligibility()
  const rows = await db()
    .prepare(
      `SELECT m.id,m.attachments,
       jsonb_agg(jsonb_build_object('part',t.part_index,'digest',t.input_digest) ORDER BY t.part_index)
        AS thumbnails
       FROM mail_card_thumbnails t JOIN messages m ON m.account_id=t.account_id AND m.id=t.message_id
       WHERE ${currentPhotos} AND m.id IN (${ids.map(() => '?').join(',')}) AND ${eligible.sql}
       GROUP BY m.account_id,m.id`,
    )
    .all<{ id: number; attachments: string; thumbnails: string }>(
      Date.now() - maxAge,
      ...ids,
      ...eligible.params,
    )
  for (const row of rows) {
    const parts = photoParts(row.attachments)
    const files = new Map(parts.map(part => [part.index, part]))
    const cached = JSON.parse(row.thumbnails) as { part: number; digest: string }[]
    const items = cached.slice(0, perCopy).flatMap(({ part, digest }) => {
      const file = files.get(part)
      if (!file) return []
      const { index, filename, contentType, size } = file
      return [{ index, filename: filename.slice(0, 180), contentType, size, id: photoId(part, digest) }]
    })
    if (items.length) {
      photos.set(row.id, {
        attachments: row.attachments,
        photos: { items, more: parts.length - items.length },
      })
    }
  }
  return photos
}

export async function mailCardPhoto(messageId: number, id: string) {
  if (!(await cardImageSchemaReady())) return
  const [part, digest] = id.split('-')
  const eligible = await cardEligibility()
  const row = await db()
    .prepare(
      `SELECT t.image,m.attachments FROM mail_card_thumbnails t
       JOIN messages m ON m.account_id=t.account_id AND m.id=t.message_id
       WHERE ${currentPhotos} AND t.message_id=? AND t.part_index=? AND left(t.input_digest,16)=?
        AND ${eligible.sql}`,
    )
    .get<{ image: Buffer; attachments: string }>(
      Date.now() - maxAge,
      messageId,
      Number(part),
      digest!,
      ...eligible.params,
    )
  if (row && photoParts(row.attachments).some(file => file.index === Number(part))) return row.image
}

export async function reconcileCardPhotos() {
  if (!(await cardImageSchemaReady())) return
  const eligible = await cardEligibility()
  await db()
    .prepare(
      `DELETE FROM mail_card_thumbnails t USING messages m WHERE t.account_id=m.account_id
       AND t.message_id=m.id AND (NOT (${eligible.sql}) OR t.created_at<? OR t.revision<>?)`,
    )
    .run(...eligible.params, Date.now() - maxAge, revision)
}
