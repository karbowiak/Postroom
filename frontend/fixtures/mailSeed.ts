// Mail fixture data: synthetic accounts, folders, tags and messages in the contract's shapes.
// Every name, address and message is fictional. fixtures/mail.ts serves them.
import type { FolderSummary, MailAccount, MailAttachment, MailMessage, MailTag, Placement, TagColor, TagDefinition } from '../api/types'
import type { Schemas } from '../api/client'

export type FixtureMessage = MailMessage & { html?: string }

export interface MailFixture {
  accounts: MailAccount[]
  folders: FolderSummary[]
  tags: TagDefinition[]
  messages: FixtureMessage[]
  drafts: Schemas['Draft'][]
  /** Next synthetic placement ID when adding new placements. */
  nextPlacementId: number
  /** Newest first. `kind`, `createdAt` and `count` feed the history (GET /api/actions). */
  actions: (Schemas['MailActionResult'] & {
    kind: Schemas['MailActionKind']
    createdAt: number
    count: number
    folder?: string | null
    polls?: number
    apply?: () => void
  })[]
  /**
   * Test-only: how the next mail actions end, as the backend can answer. `running` answers 202 and
   * finishes after `polls` reads of GET /api/actions/{id} (default 1); `partial` leaves the last
   * placement as it was; `failed` and `uncertain` change none. Unset, every action is `done`.
   */
  actionOutcome?: { state: 'running' | 'partial' | 'failed' | 'uncertain'; polls?: number; then?: 'done' | 'partial' } | null
  /** Test-only: `running` answers folder changes as still running until one read of their operation; `failed` refuses them. */
  folderOutcome?: 'running' | 'failed' | null
  /** Folder changes by request ID (GET /api/folder-operations/{id}). */
  folderOperations?: Record<string, Schemas['MailFolderResult']>
}

const personal = 1
const work = 2

export function splitAddress(raw: string): { name: string; address: string } {
  const match = raw.trim().match(/^(.*?)\s*<([^>]+)>$/)
  if (match) return { name: match[1]!.replace(/^["']|["']$/g, '').trim(), address: match[2]!.trim() }
  return { name: '', address: raw.trim() }
}

export function parseAddresses(list: string, role: Schemas['AddressRole'] = 'to'): Schemas['MessageAddress'][] {
  return list.split(',').map(s => s.trim()).filter(Boolean).map(entry => ({ ...splitAddress(entry), role }))
}

function account(id: number, label: string, email: string, idleState: string): MailAccount {
  const host = email.split('@')[1]!
  return {
    id, type: 'mail', label, email, parentId: null, provider: 'imap', generation: 1,
    keywordMirroring: false, idleState, lastAttemptAt: null, lastSyncedAt: null, lastError: null,
    syncIntervalSeconds: null, username: null, url: null,
    folders: {}, children: [],
    imap: { host: 'imap.' + host, port: 993, security: 'tls', username: email },
    smtp: { host: 'smtp.' + host, port: 465, security: 'tls', username: email },
  }
}

let nextFolderId = 1
function folder(accountId: number, path: string, role: string | null, remoteCount: number): FolderSummary {
  const name = path.split('/').pop() || path
  return {
    id: nextFolderId++, accountId, name, path, delimiter: '/', role,
    specialUse: role ? '\\' + role[0]!.toUpperCase() + role.slice(1) : null,
    selectable: true, remoteCount, total: remoteCount, unread: 0, syncedAt: null, uidValidity: 1,
  }
}

function definition(id: number, name: string, color: TagColor, description: string, bundle = false): TagDefinition {
  return { id, name, color, description, bundle }
}

export function applied(tag: TagDefinition, now: number, ai?: { state: 'accepted' | 'suggested'; score: number }): MailTag {
  return {
    id: tag.id, name: tag.name, color: tag.color, bundle: tag.bundle, updatedAt: Math.floor(now / 1000),
    source: ai ? 'ai' : 'manual', state: ai?.state ?? 'accepted', model: ai ? 'fixture-model' : null,
    score: ai?.score ?? null, reason: ai ? 'Synthetic suggestion for the preview.' : null,
  }
}

interface SeedInput {
  sender: string
  subject: string
  text: string
  date: string
  recipients?: string
  folder?: string
  accountId?: number
  flags?: string[]
  attachments?: MailAttachment[]
  tags?: MailTag[]
  html?: string
}

export function seedMail(now: number): MailFixture {
  nextFolderId = 1
  const at = (day: number, hour: number, minute: number) => new Date(Date.UTC(2026, 11, day, hour, minute)).toISOString()
  const tags = [
    definition(1, 'Studio', 'emerald', 'Print studio and production', true),
    definition(2, 'Travel', 'sky', 'Tickets, bookings and itineraries', true),
    definition(3, 'Orders', 'amber', 'Receipts and deliveries', true),
    definition(4, 'Personal', 'rose', 'Friends and family'),
    definition(5, 'Finance', 'lime', 'Bills and statements', true),
  ]
  const folders: FolderSummary[] = [
    folder(personal, 'INBOX', null, 3), folder(personal, 'Sent', 'sent', 1), folder(personal, 'Archive', 'archive', 1),
    folder(personal, 'Trash', 'trash', 0), folder(personal, 'Junk', 'junk', 0), folder(personal, 'Projects', null, 0),
    folder(work, 'INBOX', null, 2), folder(work, 'Sent', 'sent', 0), folder(work, 'Archive', 'archive', 0), folder(work, 'Clients', null, 0),
  ]
  const [studio, travel, orders, home] = tags as [TagDefinition, TagDefinition, TagDefinition, TagDefinition]
  let id = 0
  let uid = 100
  const message = (fields: SeedInput): FixtureMessage => {
    id++
    const text = fields.text
    const from = splitAddress(fields.sender)
    const recipients = fields.recipients ?? 'Alex Morgan <alex@fieldnotes.example>'
    const accountId = fields.accountId ?? personal
    const folderPath = fields.folder ?? 'INBOX'
    const folderEntry = folders.find(f => f.accountId === accountId && f.path === folderPath) ?? folders[0]!
    const sentAt = Math.floor(Date.parse(fields.date) / 1000)
    const flags = fields.flags ?? []
    const attachments = fields.attachments ?? []
    const placement: Placement = {
      placementId: id,
      revision: 1,
      accountId,
      folderId: folderEntry.id,
      folder: folderPath,
      uid: uid++,
      uidValidity: 1,
      seen: flags.includes('\\Seen'),
      flagged: flags.includes('\\Flagged'),
      answered: flags.includes('\\Answered'),
      deleted: flags.includes('\\Deleted'),
      draft: flags.includes('\\Draft') || folderEntry.role === 'drafts',
      junk: folderEntry.role === 'junk',
      sentAt,
      serverKeywords: [],
    }
    return {
      id,
      messageId: `fixture-${id}@postroom.example`,
      inReplyTo: null,
      fromName: from.name,
      fromAddress: from.address,
      addresses: parseAddresses(recipients, 'to'),
      sentAt,
      size: text.length * 2,
      bodyCached: true,
      nextOffset: null,
      textLength: text.length,
      text,
      subject: fields.subject,
      snippet: text.replace(/\s+/g, ' ').slice(0, 160),
      headers: {},
      hasAttachments: attachments.some(a => !a.inline),
      attachments,
      tags: fields.tags ?? [],
      placements: [placement],
      ...(fields.html ? { html: fields.html } : {}),
    }
  }
  const pdf = (filename: string, size: number, part = 0): MailAttachment => ({
    part, filename, contentType: 'application/pdf', size, inline: false, contentId: null,
  })
  const seed: MailFixture = {
    accounts: [account(personal, 'Personal', 'alex@fieldnotes.example', 'idle'), account(work, 'Work', 'alex@atlas.example', 'idle')],
    folders,
    tags,
    drafts: [],
    nextPlacementId: 10_000,
    actions: ([['read', 5, 78], ['archive', 2, 102], ['move', 1, 120], ['flag', 1, 144], ['trash', 4, 192]] as const).map(([kind, count, minutes], index) => ({
      id: `seed-${index + 1}`, requestId: `seed-${index + 1}`, state: 'done', changes: [], failures: [],
      kind, count, createdAt: Math.floor((now - minutes * 60_000) / 1000), folder: kind === 'move' ? 'Receipts' : null,
    })),
    messages: [
      message({
        sender: 'Mara Ellis <mara@atlas.example>', subject: 'Winter issue cover proofs', date: at(7, 10, 42),
        accountId: work, flags: ['\\Flagged'], tags: [applied(studio, now)], attachments: [pdf('Cover proofs.pdf', 482_000)],
        text: 'Hi Alex,\n\nThe first set of proofs for the winter issue is ready. We printed both versions on the uncoated stock so you can compare them in daylight.\n\nI prefer the quieter blue cover. The type holds up better than it did on screen, especially along the spine.\n\nI’ll bring both to the studio on Monday. Let me know if you want another paper sample before then.\n\nMara',
      }),
      message({
        sender: 'Northline Rail <tickets@northline.example>', subject: 'Your ticket to Copenhagen', date: at(7, 9, 18),
        tags: [applied(travel, now, { state: 'suggested', score: 0.71 })], attachments: [pdf('Rail ticket.pdf', 96_000)],
        text: 'Your seat is reserved on the 08:15 departure to Copenhagen Central.\n\nCoach 4 · Seat 12A\n\nPlease have your ticket ready when boarding.',
        html: '<h2>Your seat is reserved</h2><p>Departure <b>08:15</b> to Copenhagen Central.</p>'
          + '<table><tr><td>Coach</td><td>4</td></tr><tr><td>Seat</td><td>12A</td></tr></table>'
          + '<p><img src="https://tracking.northline.example/open.gif" alt="Northline banner"></p>'
          + '<p><a href="https://northline.example/manage">Manage your booking</a></p>'
          + '<script>document.title = "unsafe"</script><style>p { color: red }</style>',
      }),
      message({
        sender: 'Theo Park <theo@atlas.example>', subject: 'A new date for the workshop', date: at(7, 8, 6),
        accountId: work, flags: ['\\Seen'], tags: [applied(studio, now)],
        text: 'Hi Alex,\n\nThursday afternoon works for the print team. I’ve held the upstairs room from two until four.\n\nBring the sample book if you still have it.\n\nTheo',
      }),
      message({
        sender: 'June Lin <june@fieldnotes.example>', subject: 'Two stops for your weekend', date: at(6, 17, 30),
        flags: ['\\Seen', '\\Flagged'], tags: [applied(home, now)],
        attachments: [{ part: 0, filename: 'Gallery map.png', contentType: 'image/png', size: 214_000, inline: false, contentId: null }],
        text: 'The little bookshop by the station is open until six. There’s also a photography show at the gallery across the street: https://gallery.example/winter-show.\n\nI think you’d like both. Ask mailto:desk@gallery.example?subject=Tickets for tickets.\n\nJune',
      }),
      message({
        sender: 'Folio Supply <orders@folio.example>', subject: 'Your paper order is on its way', date: at(4, 14, 5),
        flags: ['\\Seen'], tags: [applied(orders, now, { state: 'accepted', score: 0.86 })],
        attachments: [pdf('Order 4821.pdf', 58_000, 0),
          { part: 1, filename: 'Stock list.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 31_000, inline: false, contentId: null }],
        text: 'Thanks for your order, Alex.\n\nTwo swatch books and the recycled stock samples have shipped together. Delivery is expected early next week.',
      }),
      message({
        sender: 'Mara Ellis <mara@atlas.example>', subject: 'Autumn issue handoff', date: new Date(Date.UTC(2026, 10, 24, 15, 0)).toISOString(),
        folder: 'Archive', flags: ['\\Seen'], tags: [applied(studio, now)],
        text: 'The final pages are with the printer. Thanks for catching the caption on page twelve.\n\nMara',
      }),
      message({
        sender: 'Alex Morgan <alex@fieldnotes.example>', recipients: 'June Lin <june@fieldnotes.example>',
        subject: 'Re: Two stops for your weekend', date: at(6, 18, 2), folder: 'Sent', flags: ['\\Seen'],
        text: 'Both sound good. I’ll go on Saturday.\n\nAlex',
      }),
    ],
  }
  // Alex's sent reply answers June's message: one conversation across Inbox and Sent.
  const bySubject = (subject: string) => seed.messages.find(m => m.subject === subject)!
  bySubject('Re: Two stops for your weekend').inReplyTo = bySubject('Two stops for your weekend').messageId
  return seed
}
