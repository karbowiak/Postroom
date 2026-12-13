// Cards inbox fixtures: grouped mail days, bundle members, card images and Mark all done,
// over the mail slice (store.mail). Every name, address and message is fictional.
import type { MailAttachment, MailTag, Placement, TagDefinition } from '../api/types'
import type { Schemas } from '../api/client'
import type { CardImageSource, MailHighlight } from '../data/mailHighlight'
import { isCardPhoto } from '../data/mailHighlight'
import { displayZone, zonedParts } from '../data/time'
import photo1 from '../assets/cards/photo-1.svg'
import photo2 from '../assets/cards/photo-2.svg'
import photo3 from '../assets/cards/photo-3.svg'
import photo4 from '../assets/cards/photo-4.svg'
import { FixtureError } from './server/router'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'
import { splitAddress } from './mailSeed'
import type { FixtureMessage } from './mailSeed'

const senderString = (m: Pick<FixtureMessage, 'fromName' | 'fromAddress'>) =>
  m.fromName ? `${m.fromName} <${m.fromAddress}>` : m.fromAddress

type Filters = {
  accountId?: number | null; folder?: string | null; collection?: string | null; unread?: boolean | null
  flagged?: boolean | null; hasAttachments?: boolean | null; tagId?: number | null; timeZone?: string | null
}

/** Cards per grouped page. The backend sends up to 50; a short page shows paging with a small mailbox. */
export const groupedPageSize = 12
const memberPageSize = 50
const triageBatchSize = 100

// Per-store archive reviews keyed by UUID.
const reviews = new WeakMap<FixtureStore, Map<string, Review>>()
interface Review { status: Schemas['MailTriageStatus']; placementIds: number[] }

const personal = 1
const work = 2

/** Highlights the cached copy supports beyond its files (invitations, parcels), by seeded message. */
const seededHighlights = new WeakMap<FixtureMessage, MailHighlight[]>()
/** Generated gradients that stand in for picture attachments: the transport carries no image bytes. */
const pictures = [photo1, photo2, photo3, photo4]

/**
 * Where card thumbnails load from with fixture data: bundled pictures, one per message and part.
 * The fixture transport carries JSON, not the image route's bytes, and `Image` loads URLs itself.
 * api/connect.ts sets it for a fixture connection only.
 */
export const fixtureCardImages: CardImageSource = (messageId, image) => {
  const index = Number(image.split('-')[0])
  return pictures[(messageId + index) % pictures.length]!
}
const file = (part: number, filename: string, contentType: string, size: number): MailAttachment => ({
  part, filename, contentType, size, inline: false, contentId: null,
})
const evidence = (source: Schemas['HighlightSource'], ...items: string[]) => ({
  source, confidence: (source === 'ai' ? 'supported' : 'confirmed-source') as Schemas['HighlightConfidence'], evidence: items,
})

/**
 * Inbox mail for the cards view across several days: today, yesterday, this week, older and last
 * year, with bundle tags that have several members on one day. Ids start at 101.
 */
export function cardsSeed(store: FixtureStore): FixtureMessage[] {
  const tag = (name: string) => store.mail.tags.find(t => t.name === name)
  const applied = (definition: TagDefinition | undefined, state: 'accepted' | 'suggested' = 'accepted'): MailTag[] => definition ? [{
    id: definition.id, name: definition.name, color: definition.color, bundle: definition.bundle, updatedAt: Math.floor(store.now / 1000),
    source: state === 'suggested' ? 'ai' : 'manual', state, model: state === 'suggested' ? 'fixture-model' : null,
    score: state === 'suggested' ? 0.68 : null, reason: state === 'suggested' ? 'Synthetic suggestion for the preview.' : null,
  }] : []
  const orders = () => applied(tag('Orders'))
  const finance = () => applied(tag('Finance'))
  const home = () => applied(tag('Personal'))
  let id = 100
  const at = (year: number, month: number, day: number, hour: number, minute: number) => new Date(Date.UTC(year, month - 1, day, hour, minute)).toISOString()
  const message = (sender: string, subject: string, text: string, date: string, options: {
    unread?: boolean; flagged?: boolean; tags?: MailTag[]; account?: number; files?: MailAttachment[]; highlights?: MailHighlight[]
  } = {}): FixtureMessage => {
    id++
    const from = splitAddress(sender)
    const accountId = options.account ?? personal
    const folderEntry = store.mail.folders.find(f => f.accountId === accountId && f.path === 'INBOX') ?? store.mail.folders[0]!
    const sentAt = Math.floor(Date.parse(date) / 1000)
    const attachments = options.files ?? []
    const placement: Placement = {
      placementId: id,
      revision: 1,
      accountId,
      folderId: folderEntry.id,
      folder: 'INBOX',
      uid: 400 + id,
      uidValidity: 1,
      seen: !options.unread,
      flagged: Boolean(options.flagged),
      answered: false,
      deleted: false,
      draft: false,
      junk: false,
      sentAt,
      serverKeywords: [],
    }
    const stored: FixtureMessage = {
      id,
      messageId: `cards-${id}@postroom.example`,
      inReplyTo: null,
      fromName: from.name,
      fromAddress: from.address,
      addresses: [{ name: 'Alex Morgan', address: 'alex@fieldnotes.example', role: 'to' }],
      sentAt,
      size: text.length * 2,
      bodyCached: true,
      nextOffset: null,
      textLength: text.length,
      text,
      subject,
      snippet: text.replace(/\s+/g, ' ').slice(0, 160),
      headers: {},
      hasAttachments: attachments.some(a => !a.inline),
      attachments,
      tags: options.tags ?? [],
      placements: [placement],
    }
    if (options.highlights) seededHighlights.set(stored, options.highlights)
    return stored
  }
  const copenhagen = 'Europe/Copenhagen'
  return [
    // Today, Monday 7 December: an Orders bundle with three members and a message with three tags.
    message('Parcelway <track@parcelway.example>', 'Your parcel is out for delivery', 'Your parcel from Folio Supply is out for delivery today between 12:00 and 15:00.', at(2026, 12, 7, 10, 5), { unread: true, tags: orders(),
      highlights: [{ kind: 'shipment', carrier: 'Parcelway', status: 'Out for delivery', trackingNumber: 'RR123456785DK', expectedAt: { iso: '2026-12-07T15:00:00', zone: copenhagen }, ...evidence('ai', 'subject', 'body:1') }] }),
    message('Harbor Bank <statements@harborbank.example>', 'Your December statement is ready', 'Your statement for the account ending 0042 is ready to view. No action is needed.', at(2026, 12, 7, 8, 30), { unread: true, tags: [...finance(), ...home(), ...applied(tag('Travel'), 'suggested')] }),
    message('Kettle & Co <orders@kettle.example>', 'Order KC-2291 confirmed', 'Thanks for your order of one stoneware teapot. We will email you again when it ships.', at(2026, 12, 7, 7, 40), { unread: true, tags: orders(),
      highlights: [{ kind: 'order', merchant: 'Kettle & Co', item: 'Stoneware teapot', quantity: 1, reference: 'KC-2291', status: 'confirmed', total: { amount: '48.00', currency: 'EUR' }, ...evidence('text', 'subject', 'body:1') }] }),
    message('Parcelway <track@parcelway.example>', 'A delivery is on its way', 'A parcel addressed to you has left the regional depot.', at(2026, 12, 7, 6, 12), { tags: orders(),
      highlights: [{ kind: 'shipment', carrier: 'Parcelway', status: 'In transit', expectedAt: { iso: '2026-12-09' }, ...evidence('ai', 'body:1') }] }),
    // Yesterday, Sunday 6 December.
    message('Oskar Lund <oskar@lund.test>', 'Dinner on Thursday?', 'We are thinking of the small place by the harbour on Thursday at seven. Are you in?', at(2026, 12, 6, 19, 45), { unread: true, tags: home(),
      highlights: [{ kind: 'event', title: 'Dinner by the harbour', start: { iso: '2026-12-10T19:00:00', zone: copenhagen }, end: { iso: '2026-12-10T21:30:00', zone: copenhagen }, location: 'Harbour Kitchen, Pier 4', ...evidence('ai', 'body:1') }] }),
    message('The Margin <letters@margin.example>', 'This week: paper, ink and patience', 'A slow letter about the craft of printing, three studio visits and a reading list for the holidays.', at(2026, 12, 6, 15, 10)),
    message('Harbor Bank <alerts@harborbank.example>', 'Card payment of 42.00 EUR', 'A card payment of 42.00 EUR to Folio Supply was approved.', at(2026, 12, 6, 13, 2), { tags: finance() }),
    message('Harbor Bank <alerts@harborbank.example>', 'Card payment of 18.50 EUR', 'A card payment of 18.50 EUR to Kettle & Co was approved.', at(2026, 12, 6, 9, 41), { unread: true, tags: finance() }),
    message('Kettle & Co <orders@kettle.example>', 'Rate your recent order', 'How was your stoneware teapot? Tell us in one click.', at(2026, 12, 6, 8, 0), { tags: orders() }),
    // Friday 4 December: two more orders join the seed's paper order.
    message('Folio Supply <orders@folio.example>', 'Invoice for order 4821', 'Your invoice for order 4821 is attached.', at(2026, 12, 4, 16, 20), { tags: orders(), files: [file(0, 'Invoice 4821.pdf', 'application/pdf', 61_000)] }),
    message('Parcelway <track@parcelway.example>', 'Delivery scheduled for Monday', 'Your parcel from Folio Supply will arrive on Monday.', at(2026, 12, 4, 11, 30), { unread: true, tags: orders(),
      highlights: [{ kind: 'shipment', carrier: 'Parcelway', status: 'Delivered', deliveredAt: { iso: '2026-12-07T09:40:00Z' }, ...evidence('ai', 'body:1') }] }),
    message('Priya Nair <priya@nair.test>', 'Photos from the opening', 'Here are a few photos from Saturday. The one of the press is my favourite.', at(2026, 12, 4, 9, 15), { flagged: true, tags: home(), files: [
      file(0, 'Opening 01.jpg', 'image/jpeg', 182_000), file(1, 'Opening 02.jpg', 'image/jpeg', 204_000),
      file(2, 'Press detail.png', 'image/png', 236_000), file(3, 'Opening 03.jpg', 'image/jpeg', 191_000),
    ] }),
    // Thursday 3 December.
    message('Ines Duarte <ines@atlas.example>', 'Budget for the spring issue', 'Here is the first pass at the spring budget. Paper costs are up a little.', at(2026, 12, 3, 14, 0), { account: work, files: [
      file(0, 'Spring budget.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 48_000),
      file(1, 'Paper quotes.pdf', 'application/pdf', 312_000), file(2, 'Issue plan.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 27_000),
      file(3, 'Printer contract.pdf', 'application/pdf', 140_000), file(4, 'Old budget.zip', 'application/zip', 1_250_000),
    ] }),
    message('Atlas Studio <calendar@atlas.example>', 'Updated: Studio review', 'The studio review moved to Thursday at 14:00 in the upstairs room.', at(2026, 12, 3, 8, 50), { account: work,
      files: [file(0, 'invite.ics', 'text/calendar', 1_400)],
      highlights: [{ kind: 'event', title: 'Studio review', start: { iso: '2026-12-10T14:00:00', zone: copenhagen }, end: { iso: '2026-12-10T15:00:00', zone: copenhagen }, location: 'Upstairs room', status: 'CONFIRMED', ...evidence('calendar', 'ical:0') }] }),
    // Tuesday 1 December: a Finance bundle.
    message('Harbor Bank <statements@harborbank.example>', 'Savings goal reached', 'You reached your savings goal for the year. Well done.', at(2026, 12, 1, 12, 0), { tags: finance() }),
    message('City Utilities <billing@utilities.example>', 'Your bill for November', 'Your bill for November is 64.20 EUR and will be paid on 15 December.', at(2026, 12, 1, 7, 30), { unread: true, tags: finance(),
      files: [file(0, 'November bill.pdf', 'application/pdf', 88_000)],
      highlights: [{ kind: 'bill', issuer: 'City Utilities', status: 'autopay', amount: { amount: '64.20', currency: 'EUR' }, dueAt: { iso: '2026-12-15' }, ...evidence('text', 'body:1') }] }),
    // Monday 30 November, older November and last year.
    message('Theo Park <theo@atlas.example>', 'Workshop notes', 'Notes from the type workshop, with the list of samples we still need.', at(2026, 11, 30, 15, 45), { account: work }),
    message('June Lin <june@fieldnotes.example>', 'Book club pick', 'December’s pick is a short novel about a lighthouse keeper. It is a quick read.', at(2026, 11, 30, 10, 5), { tags: home() }),
    message('Northline Rail <news@northline.example>', 'Winter timetable', 'The winter timetable starts on 13 December. Some morning departures change.', at(2026, 11, 20, 9, 0)),
    message('Northline Rail <tickets@northline.example>', 'Your trip to Stockholm', 'Your seats are booked: Copenhagen to Malmö, then Malmö to Stockholm on 27 December.', at(2026, 11, 20, 8, 15), {
      highlights: [{ kind: 'travel', travelType: 'train', status: 'confirmed', legs: [
        { origin: 'Copenhagen', destination: 'Malmö', departure: { iso: '2026-12-27T07:12:00', zone: copenhagen }, arrival: { iso: '2026-12-27T07:52:00', zone: copenhagen }, operator: 'Northline', serviceNumber: '1021' },
        { origin: 'Malmö', destination: 'Stockholm', departure: { iso: '2026-12-27T08:10:00', zone: copenhagen }, arrival: { iso: '2026-12-27T12:40:00', zone: copenhagen }, operator: 'Northline', serviceNumber: '532' },
      ], ...evidence('text', 'body:1') }] }),
    message('Harbour Kitchen <bookings@harbourkitchen.example>', 'Your table is booked', 'A table for four on Thursday 10 December at 19:00. See you then.', at(2026, 11, 20, 7, 30), { tags: home(),
      highlights: [{ kind: 'reservation', reservationType: 'restaurant', name: 'Harbour Kitchen', start: { iso: '2026-12-10T19:00:00', zone: copenhagen }, partySize: 4, location: 'Pier 4', status: 'confirmed', ...evidence('text', 'body:1') }] }),
    message('Folio Supply <news@folio.example>', 'New recycled stocks', 'Three new recycled stocks are in. Ask for a swatch book.', at(2026, 11, 12, 13, 25)),
    message('Mara Ellis <mara@atlas.example>', 'Holiday card proofs', 'The holiday card proofs are ready. I like the green one best.', at(2025, 12, 18, 14, 10), { account: work }),
    message('Oskar Lund <oskar@lund.test>', 'Happy holidays', 'Happy holidays from all of us. See you in the new year.', at(2025, 12, 18, 9, 30), { tags: home() }),
  ]
}

const dayOf = (date: string | null | undefined, zone: string) => {
  const p = zonedParts(date, zone)
  return p ? `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}` : null
}

/** A short stable hash: cursors name the scope they were made for, as the backend's do. */
function hash(value: string) {
  let h = 0
  for (const char of value) h = (h * 31 + char.charCodeAt(0)) >>> 0
  return h.toString(36)
}

interface Copy { msg: FixtureMessage; p: Placement }

export function mailCardsRoutes(store: FixtureStore): Routes {
  if (!reviews.has(store)) reviews.set(store, new Map())

  const roleOf = (p: Placement) => store.mail.folders.find(f => f.accountId === p.accountId && f.path === p.folder)?.role ?? null
  const isoDate = (p: Placement, msg: FixtureMessage) => {
    const sec = p.sentAt ?? msg.sentAt
    return sec != null ? new Date(sec * 1000).toISOString() : null
  }
  const matches = ({ msg, p }: Copy, q: Filters) => {
    const role = roleOf(p)
    if (q.collection) { if (role !== q.collection) return false }
    else if (q.folder) { if (p.folder.toLowerCase() !== q.folder.toLowerCase()) return false }
    else if (p.folder.toLowerCase() !== 'inbox' || role === 'trash' || role === 'junk') return false
    if (q.accountId != null && p.accountId !== Number(q.accountId)) return false
    if (q.unread != null && !p.seen !== Boolean(q.unread)) return false
    if (q.flagged != null && p.flagged !== Boolean(q.flagged)) return false
    if (q.hasAttachments && !msg.attachments.some(a => !a.inline)) return false
    if (q.tagId != null && !msg.tags.some(t => t.id === Number(q.tagId) && t.state === 'accepted')) return false
    return Boolean(isoDate(p, msg))
  }
  /**
   * What the backend's extraction finds: seeded invitations and parcels first, then one documents
   * fact for the first three non-inline files in MIME order.
   */
  const highlightsOf = (m: FixtureMessage): MailHighlight[] => {
    const files = m.attachments.filter(a => !a.inline).sort((a, b) => a.part - b.part)
    const documents: MailHighlight[] = files.length ? [{
      kind: 'documents', count: files.length, ...evidence('attachments', ...files.slice(0, 3).map(f => `parts:${f.part}`)),
      files: files.slice(0, 3).map(f => ({ filename: f.filename, type: f.contentType.toLowerCase(), size: f.size, partIndex: f.part })),
    }] : []
    return [...seededHighlights.get(m) ?? [], ...documents]
  }
  const photosOf = (m: FixtureMessage) => m.attachments.filter(a => !a.inline && isCardPhoto({ type: a.contentType })).sort((a, b) => a.part - b.part)
  const photoId = (m: FixtureMessage, part: number) => `${part}-${(hash(`${m.id}:${part}`) + '0000000000000000').slice(0, 16)}`

  /** The winning bundle tag: the first accepted tag, in tag order, whose definition bundles. */
  const winner = (m: FixtureMessage) => store.mail.tags.find(t => t.bundle && m.tags.some(a => a.id === t.id && a.state === 'accepted'))
  const card = ({ msg: m, p }: Copy): Schemas['GroupedMessage'] => {
    const tags = m.tags.filter(t => t.state !== 'rejected')
    const date = isoDate(p, m)!
    return {
      id: m.id,
      placementId: p.placementId,
      revision: p.revision,
      date,
      accountId: p.accountId,
      sender: senderString(m).slice(0, 256),
      senderName: m.fromName,
      subject: m.subject.slice(0, 256),
      snippet: m.snippet.slice(0, 240),
      unread: !p.seen,
      starred: p.flagged,
      hasAttachments: m.attachments.some(a => !a.inline),
      tags: [...tags].sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id).slice(0, 2).map(t => ({
        id: t.id, name: t.name, color: t.color as Schemas['TagColor'], state: t.state === 'suggested' ? 'suggested' : 'accepted',
      })),
      tagCount: tags.length,
      ...(highlightsOf(m).length ? { highlights: highlightsOf(m) } : {}),
    }
  }
  const sorted = (q: Filters): Copy[] => store.mail.messages
    .flatMap(msg => msg.placements.map(p => ({ msg, p })))
    .filter(copy => matches(copy, q))
    .sort((a, b) => (b.p.sentAt ?? b.msg.sentAt ?? 0) - (a.p.sentAt ?? a.msg.sentAt ?? 0) || b.p.placementId - a.p.placementId)
  const zoneOf = (q: Filters) => q.timeZone || displayZone

  /** Every card of the scope in order, each with its day: bundles stand at their newest member. */
  function cards(q: Filters) {
    const zone = zoneOf(q)
    const copies = sorted(q)
    const byDay = new Map<string, Copy[]>()
    for (const copy of copies) {
      const day = dayOf(isoDate(copy.p, copy.msg), zone)!
      byDay.set(day, [...byDay.get(day) ?? [], copy])
    }
    const out: { day: string; card: Schemas['GroupedCard'] }[] = []
    for (const [day, members] of byDay) {
      const seen = new Set<number>()
      for (const copy of members) {
        // A tag filter lists the tag's messages one by one.
        const tag = q.tagId == null ? winner(copy.msg) : undefined
        const bundle = tag ? members.filter(other => winner(other.msg)?.id === tag.id) : []
        if (tag && bundle.length > 1) {
          if (seen.has(tag.id)) continue
          seen.add(tag.id)
          const { msg: m, p } = copy
          out.push({ day, card: {
            kind: 'bundle',
            tag: { id: tag.id, name: tag.name, color: tag.color },
            total: bundle.length,
            unread: bundle.filter(x => !x.p.seen).length,
            starred: bundle.some(x => x.p.flagged),
            newest: {
              id: m.id,
              placementId: p.placementId,
              revision: p.revision,
              date: isoDate(p, m)!,
              accountId: p.accountId,
              sender: senderString(m),
              senderName: m.fromName,
              subject: m.subject,
              ...(highlightsOf(m).length ? { highlights: highlightsOf(m) } : {}),
            },
          } })
        } else {
          out.push({ day, card: { kind: 'message', message: card(copy) } })
        }
      }
    }
    return { out, byDay }
  }

  const scopeKey = (q: Filters, extra = '') => hash(JSON.stringify([q.accountId, q.folder, q.collection, q.unread, q.flagged, q.hasAttachments, q.tagId, zoneOf(q), extra]))
  const readCursor = (cursor: string | null | undefined, key: string) => {
    if (!cursor) return 0
    const [offset, owner] = cursor.split('.')
    if (owner !== key || !/^\d+$/.test(offset ?? '')) throw new FixtureError(400, 'Invalid grouped mail cursor.')
    return Number(offset)
  }

  const reviewStore = () => reviews.get(store)!
  const findReview = (id: string) => {
    const found = reviewStore().get(id)
    if (!found) throw new FixtureError(404, 'Archive review not found')
    return found
  }
  const archiveFolder = (accountId: number) => store.mail.folders.find(f => f.accountId === accountId && f.role === 'archive') ?? null
  let reviewCount = 0

  return {
    'GET /api/inbox': ({ query }) => {
      const key = scopeKey(query)
      const offset = readCursor(query.cursor, key)
      const { out, byDay } = cards(query)
      const page = out.slice(offset, offset + groupedPageSize)
      const days: Schemas['GroupedDay'][] = []
      for (const [index, entry] of page.entries()) {
        const last = days.at(-1)
        if (last && last.day === entry.day) { last.rows.push(entry.card); continue }
        const members = byDay.get(entry.day) ?? []
        days.push({
          day: entry.day, rows: [entry.card], total: members.length, unread: members.filter(x => !x.p.seen).length,
          continued: index === 0 && offset > 0 && out[offset - 1]?.day === entry.day,
        })
      }
      const next = offset + groupedPageSize < out.length ? `${offset + groupedPageSize}.${key}` : null
      return { days, nextCursor: next, timeZone: zoneOf(query) }
    },

    'GET /api/inbox/counts': ({ query }) => ({
      counts: store.mail.tags.filter(t => t.bundle).map(tag => ({
        id: tag.id,
        count: sorted({ folder: query.folder, collection: query.collection, accountId: query.accountId })
          .filter(copy => copy.msg.tags.some(t => t.id === tag.id && t.state === 'accepted')).length,
      })),
    }),

    'GET /api/inbox/members': ({ query }) => {
      const key = scopeKey(query, `${query.day}:${query.bundleTagId}`)
      const offset = readCursor(query.cursor, key)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(query.day)) throw new FixtureError(400, 'Invalid day.')
      const zone = zoneOf(query)
      const members = sorted(query).filter(copy => dayOf(isoDate(copy.p, copy.msg), zone) === query.day && winner(copy.msg)?.id === Number(query.bundleTagId))
      const next = offset + memberPageSize < members.length ? `${offset + memberPageSize}.${key}` : null
      return { messages: members.slice(offset, offset + memberPageSize).map(card), nextCursor: next, timeZone: zone }
    },

    'GET /api/messages/{id}/card-images': ({ params }) => {
      const m = store.mail.messages.find(x => x.id === Number(params.id))
      if (!m) throw new FixtureError(404, 'Message not found.')
      const inInbox = m.placements.some(p => p.folder === 'INBOX')
      const photos = inInbox ? photosOf(m) : []
      return {
        items: photos.slice(0, 3).map(p => ({
          id: photoId(m, p.part), part: p.part, filename: p.filename.slice(0, 180), contentType: p.contentType.toLowerCase(), size: p.size,
        })),
        more: Math.max(0, photos.length - 3),
      }
    },

    'POST /api/triage': ({ body }) => {
      const zone = displayZone
      const scoped = sorted({ ...body, accountId: body.mailAccountId, folder: 'INBOX' })
        .filter(copy => dayOf(isoDate(copy.p, copy.msg), zone) === body.day && (body.bundleTagId == null || winner(copy.msg)?.id === Number(body.bundleTagId)))
      const accounts = new Map<number, Schemas['MailTriageAccountPreview']>()
      const placementIds: number[] = []
      for (const copy of scoped) {
        const archive = archiveFolder(copy.p.accountId)
        const entry = accounts.get(copy.p.accountId) ?? { mailAccountId: copy.p.accountId, archiveFolder: archive?.path ?? null, eligible: 0, pinned: 0, unavailable: 0 }
        if (copy.p.flagged) entry.pinned++
        else if (!archive) entry.unavailable++
        else { entry.eligible++; placementIds.push(copy.p.placementId) }
        accounts.set(copy.p.accountId, entry)
      }
      const all = [...accounts.values()]
      const id = `00000000-0000-4000-8000-${String(++reviewCount).padStart(12, '0')}`
      const status: Schemas['MailTriageStatus'] = {
        id, scope: body, accounts: all, confirmed: false, expired: false, expiresAt: store.now + 15 * 60_000,
        eligible: placementIds.length, pinned: all.reduce((sum, a) => sum + a.pinned, 0), unavailable: all.reduce((sum, a) => sum + a.unavailable, 0),
        archived: 0, skipped: 0, failed: 0, uncertain: 0, remaining: placementIds.length, batches: [], undoActionIds: [],
        nextBatch: placementIds.length ? 0 : null,
      }
      reviewStore().set(id, { status, placementIds })
      return status
    },

    'GET /api/triage/{id}': ({ params }) => findReview(params.id).status,

    'POST /api/triage/{id}/batches': ({ params, body }) => {
      const review = findReview(params.id)
      const status = review.status
      if (status.nextBatch == null || body.batch !== status.nextBatch) throw new FixtureError(409, 'This batch already ran.')
      const batchIds = review.placementIds.slice(body.batch * triageBatchSize, (body.batch + 1) * triageBatchSize)
      const changes: Schemas['MailActionChange'][] = []
      let skipped = 0
      const flagsOf = (p: Placement) => [...(p.seen ? ['\\Seen'] : []), ...(p.flagged ? ['\\Flagged'] : [])]
      for (const pid of batchIds) {
        const msg = store.mail.messages.find(x => x.placements.some(p => p.placementId === pid))
        const p = msg?.placements.find(x => x.placementId === pid)
        const archive = p && archiveFolder(p.accountId)
        if (!p || !archive || p.folder !== 'INBOX' || p.flagged) { skipped++; continue }
        const before: Schemas['MailActionLocation'] = {
          flags: flagsOf(p), folder: p.folder, folderId: p.folderId, mailAccountId: p.accountId, uid: p.uid, uidValidity: p.uidValidity,
        }
        p.folder = archive.path
        p.folderId = archive.id
        p.revision++
        changes.push({ placementId: p.placementId, before, after: { ...before, folder: archive.path, folderId: archive.id } })
      }
      const actionId = changes.length ? `triage-${status.id.slice(-4)}-${body.batch}` : null
      if (actionId) {
        store.mail.actions.unshift({
          id: actionId, requestId: actionId, state: 'done', changes, failures: [], kind: 'archive', count: changes.length,
          createdAt: Math.floor(store.now / 1000), folder: null,
        })
      }
      const done = (body.batch + 1) * triageBatchSize >= review.placementIds.length
      status.confirmed = true
      status.archived += changes.length
      status.skipped += skipped
      status.remaining = Math.max(0, review.placementIds.length - (body.batch + 1) * triageBatchSize)
      status.nextBatch = done ? null : body.batch + 1
      status.batches.push({ batch: body.batch, size: batchIds.length, archived: changes.length, skipped, failed: 0, uncertain: 0, complete: true, actionId, undoActionId: actionId })
      if (actionId) status.undoActionIds.push(actionId)
      return status
    },
  }
}
