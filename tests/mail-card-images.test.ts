import { crc32 } from 'node:zlib'
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import sharp from 'sharp'
import { afterAll, expect, it, vi } from 'vitest'
import { authDb } from '../server/lib/accounts'
import { db } from '../server/lib/db'
import { saveGroupwarePreferences } from '../server/lib/groupware-preferences'
import { cardPhoto, photoInputBytes } from '../server/lib/mail-card-image-codec'
import { mailCardHighlights, mailCardMap } from '../server/lib/mail-card-images'
import {
  captureMailCardPhotos,
  mailCardPhoto,
  photoQuota,
  reconcileCardPhotos,
} from '../server/lib/mail-card-photos'
import { readCardInput, saveCardResult } from '../server/lib/mail-card-store'
import { listGroupedMail } from '../server/lib/mail-grouped'
import { createTestAccount, testMailAccountId } from './helpers/accounts'

const user = (name: string) =>
  createTestAccount({
    host: 'mail.example.test',
    port: 993,
    user: `${name}@example.test`,
    password: 'fixture',
  })
const alice = await user('card-photos')
const bob = await user('card-maps')
afterAll(async () => {
  for (const account of [alice, bob]) {
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
})

const pixels = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#4673a2' } })
const jpeg = await pixels(650, 400)
  .withExif({ IFD0: { Artist: 'Synthetic image' } })
  .jpeg()
  .toBuffer()

function pngChunk(type: string, value: Buffer) {
  const chunk = Buffer.alloc(value.length + 12)
  chunk.writeUInt32BE(value.length)
  chunk.write(type, 4)
  value.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

it('validates static raster structure, input and output bounds, and strips image metadata', async () => {
  const photo = await cardPhoto(jpeg, 'image/jpeg')
  expect(photo).toMatchObject({ width: 480, height: 295 })
  expect(photo!.image.length).toBeLessThanOrEqual(48 * 1024)
  expect((await sharp(photo!.image).metadata()).exif).toBeUndefined()
  expect(
    await cardPhoto(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/jpeg'),
  ).toBeUndefined()
  expect(await cardPhoto(Buffer.alloc(photoInputBytes + 1), 'image/jpeg')).toBeUndefined()
  expect(await cardPhoto(jpeg.subarray(0, -4), 'image/jpeg')).toBeUndefined()
  const truncated = Buffer.concat([jpeg.subarray(0, -50), jpeg.subarray(-2)])
  expect(await cardPhoto(truncated, 'image/jpeg')).toBeUndefined()
  expect(await cardPhoto(await pixels(80, 60).jpeg().toBuffer(), 'image/jpeg')).toBeUndefined()
  const png = await pixels(120, 120).png().toBuffer()
  expect(await cardPhoto(png, 'image/png')).toBeDefined()
  const animated = Buffer.concat([png.subarray(0, 33), pngChunk('acTL', Buffer.alloc(8)), png.subarray(33)])
  expect(await cardPhoto(animated, 'image/png')).toBeUndefined()
  const size = Buffer.from(png.subarray(16, 29))
  size.writeUInt32BE(5000)
  size.writeUInt32BE(5000, 4)
  const giant = Buffer.concat([png.subarray(0, 8), pngChunk('IHDR', size), png.subarray(33)])
  expect(await cardPhoto(giant, 'image/png')).toBeUndefined()
})

async function copy(uid: number, attachments: unknown[] = []) {
  const box = await db()
    .prepare(
      `INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')
        ON CONFLICT(account_id,mail_account_id,path) DO UPDATE SET name=excluded.name RETURNING id`,
    )
    .get<{ id: number }>(await testMailAccountId())
  return (
    await db()
      .prepare(
        `INSERT INTO messages(mailbox_id,uid,subject,date,flags,content_hash,indexed_at,attachments)
       VALUES(?,?,'Fixture',CURRENT_TIMESTAMP,'[]',?,'now',?::text::jsonb)`,
      )
      .run(box!.id, uid, `card-image-${uid}`, JSON.stringify(attachments))
  ).lastInsertRowid
}

async function attachedPhotos() {
  const parsed = await simpleParser(
    [
      'From: sender@example.test',
      'Content-Type: multipart/mixed; boundary="fixture"',
      '',
      ...Array.from({ length: 5 }, (_, i) =>
        [
          '--fixture',
          'Content-Type: image/jpeg',
          `Content-Disposition: ${i ? 'attachment' : 'inline'}; filename="photo-${i}.jpg"`,
          'Content-Transfer-Encoding: base64',
          '',
          jpeg.toString('base64'),
        ].join('\r\n'),
      ),
      '--fixture--',
    ].join('\r\n'),
  )
  const metadata = parsed.attachments.map(({ filename, contentType, size }, index) => ({
    index,
    filename,
    contentType,
    size,
    inline: index === 0,
  }))
  return { parsed, metadata }
}

it('serves only local, account-owned derivatives and drops junk or deleted copies without a network request', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  const connect = vi
    .spyOn(ImapFlow.prototype, 'connect')
    .mockRejectedValue(new Error('Unexpected IMAP request'))
  try {
    const { parsed, metadata } = await attachedPhotos()
    const [id, imageId] = await alice.run(async () => {
      const historic = await copy(1, metadata)
      const id = await copy(2, metadata)
      await captureMailCardPhotos(id, parsed)
      const rows = (await listGroupedMail({})).days.flatMap(day => day.rows)
      const photos = rows.find(row => row.kind === 'message' && row.message.id === id)
      const indexed = photos?.kind === 'message' ? photos.message.highlight?.photos : undefined
      expect(indexed?.items.map(photo => photo.index)).toEqual([1, 2, 3])
      expect(indexed?.more).toBe(1)
      expect((await mailCardHighlights([historic])).get(historic)?.photos).toBeUndefined()
      const imageId = indexed!.items[0]!.id
      expect(await mailCardPhoto(id, imageId)).toBeDefined()
      expect(
        await db().prepare("SELECT count(*)::int AS count FROM messages WHERE flags::text='[]'").get(),
      ).toEqual({ count: 2 })
      await db()
        .prepare('UPDATE messages SET flags=? WHERE id=?')
        .run(JSON.stringify(['$Junk']), id)
      expect(await mailCardPhoto(id, imageId)).toBeUndefined()
      await reconcileCardPhotos()
      expect(await db().prepare('SELECT count(*)::int AS count FROM mail_card_thumbnails').get()).toEqual({
        count: 0,
      })
      await db().prepare("UPDATE messages SET flags='[]' WHERE id=?").run(id)
      await captureMailCardPhotos(id, parsed)
      return [id, imageId] as const
    })
    expect(await bob.run(() => mailCardPhoto(id, imageId))).toBeUndefined()
    await alice.run(async () => {
      await db().prepare('DELETE FROM messages WHERE id=?').run(id)
      expect(await db().prepare('SELECT count(*)::int AS count FROM mail_card_thumbnails').get()).toEqual({
        count: 0,
      })
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  } finally {
    fetch.mockRestore()
    connect.mockRestore()
  }
})

it('evicts the oldest thumbnail bytes at the per-account quota', async () => {
  await alice.run(async () => {
    const { parsed, metadata } = await attachedPhotos()
    const old = await copy(3, metadata)
    const fresh = await copy(4, metadata)
    await db()
      .prepare(
        `INSERT INTO mail_card_thumbnails (message_id,part_index,revision,input_digest,width,height,mime_type,image,created_at)
        SELECT ?,part,1,repeat('0',64),1,1,'image/webp',decode(repeat('00',49152),'hex'),?
        FROM generate_series(1,?::int) part`,
      )
      .run(old, Date.now() - 3600_000, Math.floor(photoQuota / 49152) + 1)
    await captureMailCardPhotos(fresh, parsed)
    const remaining = await db()
      .prepare('SELECT sum(byte_count)::int AS bytes FROM mail_card_thumbnails')
      .get<{ bytes: number }>()
    expect(remaining!.bytes).toBeLessThanOrEqual(photoQuota)
    expect(remaining!.bytes).toBeGreaterThan(photoQuota - 49152)
    expect(
      await db()
        .prepare('SELECT count(*)::int AS count FROM mail_card_thumbnails WHERE message_id=?')
        .get(fresh),
    ).toEqual({ count: 3 })
  })
})

it('uses a cached geocode, fetches fixed tile paths on image demand and honors the map cache and setting', async () => {
  const tile = await pixels(256, 256).png().toBuffer()
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    const headers = { 'cache-control': 'max-age=3600', etag: '"fixture"' }
    if (new Headers(options?.headers).get('If-None-Match') === '"fixture"') {
      return new Response(null, { status: 304, headers })
    }
    return new Response(new Uint8Array(tile), { headers })
  })
  try {
    await bob.run(async () => {
      const id = await copy(1)
      const input = (await readCardInput(id))!
      await saveCardResult(input, 'local', [
        {
          kind: 'event',
          source: 'calendar',
          confidence: 'confirmed-source',
          evidence: ['ical:0'],
          title: 'Synthetic event',
          location: 'Public library',
          start: { iso: '2027-01-01' },
        },
      ])
      expect((await mailCardHighlights([id])).get(id)).not.toHaveProperty('mapImageId')
      await db()
        .prepare(
          `INSERT INTO event_places(query,found,lat,lon,south,north,west,east,created_at)
         VALUES('public library',true,55.67,12.58,55.67,55.67,12.58,12.58,?)`,
        )
        .run(Date.now())
      const highlight = (await mailCardHighlights([id])).get(id)
      expect(highlight?.kind).toBe('event')
      const imageId = highlight?.kind === 'event' ? highlight.mapImageId! : ''
      expect(imageId).toMatch(/^[a-f0-9]{64}$/)
      expect(fetch).not.toHaveBeenCalled()
      const image = await mailCardMap(id, imageId)
      expect(image).toBeDefined()
      expect(await sharp(image!).metadata()).toMatchObject({ format: 'webp', width: 256, height: 144 })
      expect(fetch.mock.calls.length).toBeGreaterThan(0)
      expect(fetch.mock.calls.length).toBeLessThanOrEqual(4)
      for (const [url, options] of fetch.mock.calls) {
        expect(url).toMatch(/^https:\/\/tile\.openstreetmap\.org\/14\/\d+\/\d+\.png$/)
        expect(new Headers(options?.headers).get('User-Agent')).toMatch(/^Postroom\//)
      }
      fetch.mockClear()
      expect(await mailCardMap(id, imageId)).toEqual(image)
      await db().prepare('DELETE FROM mail_card_maps').run()
      expect(await mailCardMap(id, imageId)).toEqual(image)
      expect(fetch).not.toHaveBeenCalled()
      await db().prepare('DELETE FROM mail_card_maps').run()
      await db().prepare('UPDATE mail_card_map_tiles SET expires_at=0').run()
      expect(await mailCardMap(id, imageId)).toEqual(image)
      expect(fetch).toHaveBeenCalled()
      for (const [, options] of fetch.mock.calls) {
        expect(new Headers(options?.headers).get('If-None-Match')).toBe('"fixture"')
      }
      fetch.mockClear()
      await saveGroupwarePreferences({
        defaultCalendarId: null,
        defaultAddressBookId: null,
        syncIntervalMinutes: 5,
        showEventMaps: false,
      })
      expect((await mailCardHighlights([id])).get(id)).not.toHaveProperty('mapImageId')
      expect(await mailCardMap(id, imageId)).toBeUndefined()
      expect(fetch).not.toHaveBeenCalled()
    })
  } finally {
    fetch.mockRestore()
  }
}, 15_000)
