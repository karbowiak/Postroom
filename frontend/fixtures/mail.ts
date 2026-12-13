// The mail routes of the fixture backend over the seed in fixtures/mailSeed.ts.
import type { MailSummary, Placement } from '../api/types'
import type { Schemas } from '../api/client'
import { formatAddresses } from '../data/mail'
import { FixtureError } from './server/router'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'
import { applied } from './mailSeed'
import type { FixtureMessage, MailFixture } from './mailSeed'

const senderString = (m: Pick<FixtureMessage, 'fromName' | 'fromAddress'>) =>
  m.fromName ? `${m.fromName} <${m.fromAddress}>` : m.fromAddress

/** The contract's `format: uuid` for write request IDs. */
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const roleOf = (store: FixtureStore, p: Placement) =>
  store.mail.folders.find(f => f.accountId === p.accountId && f.path === p.folder)?.role ?? null

function summary(message: FixtureMessage, p: Placement): MailSummary {
  return {
    id: message.id,
    placementId: p.placementId,
    revision: p.revision,
    accountId: p.accountId,
    folderId: p.folderId,
    folder: p.folder,
    uid: p.uid,
    uidValidity: p.uidValidity,
    seen: p.seen,
    flagged: p.flagged,
    answered: p.answered,
    deleted: p.deleted,
    draft: p.draft,
    junk: p.junk,
    sentAt: p.sentAt ?? message.sentAt ?? null,
    fromAddress: message.fromAddress,
    fromName: message.fromName,
    addresses: message.addresses,
    subject: message.subject,
    snippet: message.snippet,
    hasAttachments: message.hasAttachments,
    attachments: message.attachments,
    serverKeywords: p.serverKeywords,
    tags: message.tags,
  }
}

interface PlacementQuery {
  query?: string
  collection?: string
  folder?: string
  accountId?: number
  unread?: boolean
  flagged?: boolean
  hasAttachments?: boolean
  tagId?: number
  review?: boolean
  keyword?: string
}

function matches(store: FixtureStore, msg: FixtureMessage, p: Placement, query: PlacementQuery) {
  const term = typeof query.query === 'string' ? query.query.trim().toLowerCase() : ''
  if (term) {
    const fields = [senderString(msg), msg.subject, msg.text, formatAddresses(msg.addresses), ...msg.tags.map(t => t.name)]
    if (!fields.some(field => field.toLowerCase().includes(term))) return false
  } else {
    const role = roleOf(store, p)
    if (query.collection) { if (role !== query.collection) return false }
    else if (query.folder) { if (p.folder.toLowerCase() !== String(query.folder).toLowerCase()) return false }
    else if (role === 'trash' || role === 'junk') return false
  }
  if (query.accountId !== undefined && p.accountId !== Number(query.accountId)) return false
  if (query.unread !== undefined && p.seen === Boolean(query.unread)) return false
  if (query.flagged !== undefined && p.flagged !== Boolean(query.flagged)) return false
  if (query.hasAttachments && !msg.attachments.some(a => !a.inline)) return false
  if (query.tagId !== undefined && !msg.tags.some(t => t.id === Number(query.tagId) && t.state === 'accepted')) return false
  if (query.review && !msg.tags.some(t => t.state === 'suggested')) return false
  if (typeof query.keyword === 'string' && !p.serverKeywords.some(k => k.toLowerCase() === String(query.keyword).toLowerCase())) return false
  return true
}

const frames = new Map<string, number>()
/** Seconds a sent message waits so Undo can cancel it. */
export const sendDelay = 5

type StoredAction = MailFixture['actions'][number]
function actionResult({ kind: _kind, createdAt: _created, count: _count, folder: _folder, polls: _polls, apply: _apply, ...result }: StoredAction): Schemas['MailActionResult'] {
  return result
}

const flagsOf = (p: Placement) => [...(p.seen ? ['\\Seen'] : []), ...(p.flagged ? ['\\Flagged'] : [])]

/** Queued drafts whose send time passed become sent messages in the account's Sent folder. */
export function settleQueuedDrafts(store: FixtureStore) {
  for (const draft of store.mail.drafts) {
    if (draft.state !== 'queued' || (draft.sendAt ?? 0) > Date.now()) continue
    draft.state = 'sent'
    const account = store.mail.accounts.find(a => a.id === draft.mailAccountId) ?? store.mail.accounts[0]!
    const sent = store.mail.folders.find(f => f.accountId === account.id && f.role === 'sent')
    const id = Math.max(0, ...store.mail.messages.map(m => m.id)) + 1
    const placementId = store.mail.nextPlacementId++
    const sentAt = Math.floor(store.now / 1000)
    store.mail.messages.push({
      id,
      messageId: draft.messageId,
      inReplyTo: draft.inReplyTo ?? null,
      fromName: 'Alex Morgan',
      fromAddress: account.email ?? 'alex@fieldnotes.example',
      addresses: draft.to.map(address => ({ name: '', address, role: 'to' })),
      sentAt,
      size: draft.text.length,
      bodyCached: true,
      nextOffset: null,
      text: draft.text,
      textLength: draft.text.length,
      subject: draft.subject,
      snippet: draft.text.replace(/\s+/g, ' ').slice(0, 160),
      headers: {},
      hasAttachments: false,
      attachments: [],
      tags: [],
      placements: [{
        placementId,
        revision: 1,
        accountId: account.id,
        folderId: sent?.id ?? 2,
        folder: sent?.path ?? 'Sent',
        uid: id + 1000,
        uidValidity: 1,
        seen: true,
        flagged: false,
        answered: false,
        deleted: false,
        draft: false,
        junk: false,
        sentAt,
        serverKeywords: [],
      }],
    })
  }
}

/**
 * The unfiltered Drafts or Outbox list, newest first: local drafts (or outgoing ones) and, for Drafts,
 * the provider's copies in a Drafts folder. GET /api/status `mail.queues` counts the same rows.
 */
export function queueRows(store: FixtureStore, queue: 'drafts' | 'outbox'): Schemas['MailQueueItem'][] {
  settleQueuedDrafts(store)
  const local = store.mail.drafts.filter(d => queue === 'drafts' ? d.state === 'draft' : d.state !== 'draft' && d.state !== 'sent')
  const rows: Schemas['MailQueueItem'][] = local.map(d => queue === 'drafts' ? {
    kind: 'draft' as const,
    id: 'draft:' + d.id,
    draftId: d.id,
    revision: d.revision,
    state: d.state,
    subject: d.subject,
    recipients: d.to.join(', '),
    snippet: d.text.replace(/\s+/g, ' ').slice(0, 160),
    attachmentCount: d.attachments.length,
    accountId: d.mailAccountId ?? null,
    date: new Date(d.updatedAt).toISOString(),
  } : {
    kind: 'outbox' as const,
    id: 'draft:' + d.id,
    draftId: d.id,
    revision: d.revision,
    state: d.state,
    subject: d.subject,
    recipients: d.to.join(', '),
    snippet: d.text.replace(/\s+/g, ' ').slice(0, 160),
    attachmentCount: d.attachments.length,
    accountId: d.mailAccountId ?? null,
    date: new Date(d.updatedAt).toISOString(),
    sendAt: d.sendAt ?? null,
    error: d.error ?? null,
    warning: d.warning ?? null,
  })
  if (queue === 'drafts') {
    for (const m of store.mail.messages) {
      for (const p of m.placements) {
        if (roleOf(store, p) !== 'drafts') continue
        rows.push({
          kind: 'message',
          id: 'mail:' + p.placementId,
          messageId: m.id,
          placementId: p.placementId,
          folder: p.folder,
          sender: senderString(m),
          subject: m.subject,
          recipients: formatAddresses(m.addresses),
          snippet: m.snippet,
          attachmentCount: m.attachments.length,
          accountId: p.accountId,
          date: p.sentAt != null ? new Date(p.sentAt * 1000).toISOString() : null,
        })
      }
    }
  }
  return rows.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
}

export function mailRoutes(store: FixtureStore): Routes {
  /** The saved entries that allow `address`: the address, then domains at or above its domain. */
  const allowingEntries = (address: string) => {
    const domain = address.split('@')[1]?.toLowerCase() ?? ''
    return store.settings.senders
      .filter(s => s.address.toLowerCase() === address.toLowerCase()
        || (!s.address.includes('@') && (domain === s.address.toLowerCase() || domain.endsWith('.' + s.address.toLowerCase()))))
      .sort((a, b) => Number(!a.address.includes('@')) - Number(!b.address.includes('@')))
  }
  const byId = (id: number) => {
    const found = store.mail.messages.find(m => m.id === id)
    if (!found) throw new FixtureError(404, 'Message not found')
    return found
  }
  const byPlacementId = (placementId: number) => {
    for (const msg of store.mail.messages) {
      const placement = msg.placements.find(p => p.placementId === placementId)
      if (placement) return { msg, placement }
    }
    throw new FixtureError(404, 'Message placement not found')
  }
  const findDraft = (id: string) => {
    const found = store.mail.drafts.find(d => d.id === id)
    if (!found) throw new FixtureError(404, 'Draft not found')
    return found
  }
  const settleDrafts = () => settleQueuedDrafts(store)
  const findAction = (id: string) => {
    const found = store.mail.actions.find(a => a.id === id)
    if (!found) throw new FixtureError(404, 'Action not found')
    return found
  }

  const recordFolderOp = (result: Schemas['MailFolderResult']) => {
    if (store.mail.folderOutcome === 'failed') {
      return { ...result, changedFolders: 0, movedMessages: 0, state: 'failed' as const, error: 'The provider refused the folder change', destination: null }
    }
    store.mail.folderOperations = { ...store.mail.folderOperations, [result.requestId]: result }
    return store.mail.folderOutcome === 'running' ? { ...result, state: 'running' as const } : result
  }

  return {
    'GET /api/messages': ({ query }) => {
      if (query.limit !== undefined && (query.limit < 1 || query.limit > 100)) throw new FixtureError(400, 'Invalid mail filters.')
      const all = store.mail.messages
        .flatMap(msg => msg.placements.map(p => ({ msg, p })))
        .filter(({ msg, p }) => matches(store, msg, p, query))
        .sort((a, b) => (b.p.sentAt ?? b.msg.sentAt ?? 0) - (a.p.sentAt ?? a.msg.sentAt ?? 0) || b.p.placementId - a.p.placementId)
      const offset = query.offset ?? 0
      const limit = query.limit ?? 100
      const indexed = store.mail.messages.length
      return {
        messages: all.slice(offset, offset + limit).map(({ msg, p }) => summary(msg, p)),
        total: all.length,
        unread: all.filter(({ p }) => !p.seen).length,
        mode: query.query ? (query.mode ?? 'keyword') : 'recent',
        warnings: [],
        nextOffset: offset + limit < all.length ? offset + limit : null,
        coverage: { indexedMessages: indexed, remoteMessages: indexed, complete: true },
      }
    },

    'GET /api/messages/{id}': ({ params }) => {
      const { html: _html, ...message } = byId(params.id)
      return message
    },

    // As the backend: the conversation's root follows In-Reply-To through the stored messages; each
    // message lists its Inbox copy, else its newest, and drafts, junk and Trash stay out.
    'GET /api/messages/{id}/conversation': ({ params }) => {
      const opened = byId(params.id)
      const root = (message: FixtureMessage) => {
        let current = message
        for (let step = 0; step < 32 && current.inReplyTo; step++) {
          const parent = store.mail.messages.find(m => m.messageId === current.inReplyTo)
          if (!parent) return current.inReplyTo
          current = parent
        }
        return current.messageId ?? `id:${current.id}`
      }
      const key = root(opened)
      const shown = (p: Placement) => !p.draft && !p.deleted && !p.junk && !['junk', 'trash'].includes(roleOf(store, p) ?? '')
      const inbox = (p: Placement) => (roleOf(store, p) ?? p.folder.toLowerCase()) === 'inbox'
      const messages = store.mail.messages
        .filter(m => m.id === opened.id || root(m) === key)
        .flatMap(m => {
          const copies = m.placements.filter(shown).sort((a, b) => Number(inbox(b)) - Number(inbox(a)) || b.placementId - a.placementId)
          const copy = copies[0]
          return copy ? [{
            id: m.id, placementId: copy.placementId, accountId: copy.accountId, folder: copy.folder,
            role: roleOf(store, copy) ?? (inbox(copy) ? 'inbox' : null), subject: m.subject, fromName: m.fromName,
            fromAddress: m.fromAddress, date: m.sentAt ? new Date(m.sentAt * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') : null,
            snippet: m.snippet, unread: !copy.seen, current: m.id === opened.id,
          }] : []
        })
        .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.id - b.id)
      return { messages }
    },

    // Remote images stay blocked unless allowed once (`external: 'once'`) or always for the sender
    // (a saved address, or a domain at or above the sender's), as the backend looks them up.
    'POST /api/messages/{id}/render': ({ params, body }) => {
      const message = byId(params.id)
      const token = `fixture-${params.id}-${frames.size}`
      const senderAddress = message.fromAddress
      const allowedBy = allowingEntries(senderAddress)[0]?.address ?? null
      const alwaysAllowed = allowedBy !== null
      const externalAllowed = alwaysAllowed || body.external === 'once'
      if (message.html) frames.set(token, params.id)
      const external = (message.html?.match(/<img[^>]+src="https?:/g) ?? []).length
      // As the backend's native fragment: remote images stay only once allowed.
      const sanitized = (message.html ?? '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '')
        .replace(/<img[^>]*>/g, image => externalAllowed && /src="https:/.test(image) ? image : '')
      return {
        text: message.text,
        frameUrl: message.html ? `/api/messages/${params.id}/frame?t=${token}` : null,
        nativeHtml: sanitized,
        externalCount: external,
        externalAllowed,
        alwaysAllowed,
        allowedBy,
        failed: 0,
        senderVerified: false,
        senderAddress,
        shortcutToken: null,
        fallback: null,
        replyAddresses: null,
        senderNotice: null,
        trustedReporter: null,
      }
    },

    'PUT /api/messages/{id}/sender-policy': ({ params, body }) => {
      const message = byId(params.id)
      const senderAddress = message.fromAddress
      if (body.allow) {
        const entry = body.domain ? senderAddress.split('@')[1]! : senderAddress
        if (!store.settings.senders.some(s => s.address.toLowerCase() === entry.toLowerCase())) {
          store.settings.senders.push({ address: entry, createdAt: Math.floor(store.now / 1000) })
        }
      } else {
        const allowing = new Set(allowingEntries(senderAddress))
        store.settings.senders = store.settings.senders.filter(s => !allowing.has(s))
      }
      const allowedBy = allowingEntries(senderAddress)[0]?.address ?? null
      return { senderAddress, alwaysAllowed: allowedBy !== null, allowedBy }
    },

    'GET /api/messages/{id}/frame': ({ params, query }) => {
      if (frames.get(query.t) !== params.id) throw new FixtureError(404, 'Frame not found')
      return (byId(params.id).html ?? '') as never
    },

    'GET /api/messages/{id}/inspect': ({ params }) => {
      const m = byId(params.id)
      const domain = (m.fromAddress.split('@')[1] ?? 'example.test').trim()
      const signed = domain.endsWith('atlas.example') || domain.endsWith('northline.example')
      const headers = [
        `Return-Path: <${m.fromAddress}>`, `From: ${senderString(m)}`, `To: ${formatAddresses(m.addresses)}`, `Subject: ${m.subject}`,
        `Date: ${new Date((m.sentAt ?? Math.floor(store.now / 1000)) * 1000).toUTCString()}`, `Message-ID: <${m.messageId ?? 'unknown@postroom.example'}>`, 'MIME-Version: 1.0',
        `Content-Type: ${m.html ? 'multipart/alternative; boundary="fixture"' : 'text/plain; charset=utf-8'}`,
        `Authentication-Results: mx.postroom.example; spf=${signed ? 'pass' : 'none'} smtp.mailfrom=${domain}; dkim=${signed ? 'pass' : 'none'} header.d=${domain}; dmarc=${signed ? 'pass' : 'none'}`,
      ].join('\n')
      const claims = (['spf', 'dkim', 'dmarc'] as const).map(method => ({ method, result: signed ? 'pass' : 'none', domain, aligned: signed }))
      const sanitized = (m.html ?? '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<img[^>]*>/g, '')
      return {
        headers, html: m.html ?? '', sanitizedHtml: sanitized, sanitizedFallback: null, text: m.text, messageId: m.messageId,
        externalCount: (m.html?.match(/<img[^>]+src="https?:/g) ?? []).length, omittedResources: (m.html?.match(/<script/g) ?? []).length,
        attachments: m.attachments.map(a => ({ filename: a.filename, contentType: a.contentType, size: a.size, disposition: a.inline ? 'inline' : 'attachment', cid: a.contentId ?? null })),
        authenticationReport: { authservId: 'mx.postroom.example', results: claims },
        senderVerdict: { verified: signed, reporter: signed ? 'mx.postroom.example' : null, results: claims },
        senderNotice: null,
      }
    },

    'GET /api/folders': () => {
      const placements = store.mail.messages.flatMap(m => m.placements)
      return store.mail.folders.map(f => {
        const inside = placements.filter(p => p.accountId === f.accountId && p.folder === f.path)
        return { ...f, total: inside.length, unread: inside.filter(p => !p.seen).length }
      })
    },

    'GET /api/folder-operations/{id}': ({ params }) => {
      const operation = store.mail.folderOperations?.[params.id]
      if (!operation) throw new FixtureError(404, 'Folder operation not found')
      if (operation.state === 'running') operation.state = 'applied'
      return operation
    },

    'POST /api/folders': ({ body }) => {
      const accountId = body.mailAccountId ?? store.mail.accounts[0]!.id
      const own = store.mail.folders.filter(f => f.accountId === accountId)
      const base: Schemas['MailFolderResult'] = {
        action: 'create', path: body.path, requestId: body.requestId, mailAccountId: accountId,
        changedFolders: 1, movedMessages: 0, state: 'applied', error: null, destination: null,
      }
      if (store.mail.folderOutcome === 'failed') return recordFolderOp(base)
      if (own.some(f => f.path.toLowerCase() === body.path.toLowerCase())) throw new FixtureError(409, 'A folder with that name already exists')
      const name = body.path.split('/').pop() || body.path
      store.mail.folders.push({
        id: Math.max(0, ...store.mail.folders.map(f => f.id)) + 1, accountId, name, path: body.path, delimiter: '/',
        role: null, specialUse: null, selectable: true, remoteCount: 0, total: 0, unread: 0, syncedAt: null, uidValidity: 1,
      })
      return recordFolderOp(base)
    },

    'PATCH /api/folders/{id}': ({ params, body }) => {
      const folder = store.mail.folders.find(f => f.id === Number(params.id))
      if (!folder) throw new FixtureError(404, 'Folder not found')
      if (folder.role || folder.path === 'INBOX') throw new FixtureError(400, 'System folders cannot change')
      const oldPath = folder.path
      const base: Schemas['MailFolderResult'] = {
        action: 'rename', path: oldPath, requestId: body.requestId, mailAccountId: folder.accountId,
        changedFolders: 1, movedMessages: 0, state: 'applied', error: null, destination: body.destination,
      }
      if (store.mail.folderOutcome === 'failed') return recordFolderOp(base)
      const placements = store.mail.messages.flatMap(m => m.placements).filter(p => p.accountId === folder.accountId && p.folder === oldPath)
      folder.path = body.destination
      folder.name = body.destination.split('/').pop() || body.destination
      placements.forEach(p => { p.folder = body.destination })
      return recordFolderOp({ ...base, movedMessages: placements.length })
    },

    'DELETE /api/folders/{id}': ({ params, query }) => {
      const folder = store.mail.folders.find(f => f.id === Number(params.id))
      if (!folder) throw new FixtureError(404, 'Folder not found')
      if (folder.role || folder.path === 'INBOX') throw new FixtureError(400, 'System folders cannot change')
      const trash = store.mail.folders.find(f => f.accountId === folder.accountId && f.role === 'trash')
      const base: Schemas['MailFolderResult'] = {
        action: 'delete', path: folder.path, requestId: query.requestId, mailAccountId: folder.accountId,
        changedFolders: 1, movedMessages: 0, state: 'applied', error: null, destination: trash?.path ?? null,
      }
      if (store.mail.folderOutcome === 'failed') return recordFolderOp(base)
      const placements = store.mail.messages.flatMap(m => m.placements).filter(p => p.accountId === folder.accountId && p.folder === folder.path)
      placements.forEach(p => { p.folder = trash?.path ?? 'Trash'; if (trash) p.folderId = trash.id })
      store.mail.folders = store.mail.folders.filter(f => f !== folder)
      return recordFolderOp({ ...base, movedMessages: placements.length })
    },

    'GET /api/tags': () => store.mail.tags,

    // Tags in display order with their counts, and the keywords seen on the server that no tag maps.
    'GET /api/tags/summary': () => {
      const visible = store.mail.messages.filter(m => m.placements.some(p => !['trash', 'junk'].includes(roleOf(store, p) ?? '')))
      const keywords = new Map<string, { keyword: string; count: number }>()
      for (const message of visible) {
        for (const placement of message.placements) {
          for (const keyword of placement.serverKeywords) {
            const key = keyword.toLowerCase()
            keywords.set(key, { keyword: keywords.get(key)?.keyword ?? keyword, count: (keywords.get(key)?.count ?? 0) + 1 })
          }
        }
      }
      return {
        tags: store.mail.tags.map(tag => ({
          ...tag, imapKeyword: null,
          count: visible.filter(m => m.tags.some(t => t.id === tag.id && t.state === 'accepted')).length,
          suggestions: visible.filter(m => m.tags.some(t => t.id === tag.id && t.state === 'suggested')).length,
        })),
        serverKeywords: [...keywords.values()].sort((a, b) => b.count - a.count || a.keyword.localeCompare(b.keyword)),
      }
    },

    'POST /api/actions': ({ body }) => {
      if (!uuidPattern.test(body.requestId)) throw new FixtureError(400, 'requestId must be a UUID.')
      const outcome = store.mail.actionOutcome
      const changes: Schemas['MailActionChange'][] = []
      const finalState = outcome?.state === 'running' ? outcome.then ?? 'done' : outcome?.state ?? 'done'
      const untouched = finalState === 'partial' ? body.placementIds.slice(-1) : finalState === 'done' ? [] : body.placementIds
      const applyChanges = () => {
        for (const placementId of body.placementIds) {
          if (untouched.includes(placementId)) continue
          const { placement: p } = byPlacementId(placementId)
          const before: Schemas['MailActionLocation'] = {
            flags: flagsOf(p), folder: p.folder, folderId: p.folderId, mailAccountId: p.accountId, uid: p.uid, uidValidity: p.uidValidity,
          }
          const moveRole = (role: string) => {
            const target = store.mail.folders.find(f => f.accountId === p.accountId && (role === 'inbox' ? f.path === 'INBOX' : f.role === role))
            if (target) { p.folder = target.path; p.folderId = target.id; p.junk = role === 'junk' }
          }
          if (body.action === 'read') p.seen = true
          if (body.action === 'unread') p.seen = false
          if (body.action === 'flag') p.flagged = true
          if (body.action === 'unflag') p.flagged = false
          if (body.action === 'archive' || body.action === 'trash' || body.action === 'junk') moveRole(body.action)
          if (body.action === 'not-junk') moveRole('inbox')
          if (body.action === 'move' && body.folder) {
            const targetAccount = body.mailAccountId ?? p.accountId
            const target = store.mail.folders.find(f => f.accountId === targetAccount && f.path === body.folder)
            p.folder = body.folder
            p.accountId = targetAccount
            if (target) p.folderId = target.id
          }
          p.revision++
          changes.push({
            placementId,
            before,
            after: { ...before, flags: flagsOf(p), folder: p.folder, folderId: p.folderId, mailAccountId: p.accountId },
          })
        }
      }
      const failures: Schemas['MailActionFailure'][] = untouched.map(placementId => ({
        placementId, status: finalState === 'uncertain' ? 'uncertain' as const : 'failed' as const,
        error: finalState === 'uncertain' ? 'The provider did not confirm the change' : 'The provider refused the change',
      }))
      const result: StoredAction = {
        id: `action-${store.mail.actions.length + 1}`, requestId: body.requestId, state: finalState, changes, failures,
        error: finalState === 'failed' ? 'The provider refused the change' : null,
        kind: body.action, count: body.placementIds.length, createdAt: Math.floor(store.now / 1000), folder: body.folder ?? null,
      }
      if (outcome?.state === 'running') {
        result.state = 'running'
        result.failures = []
        result.error = null
        result.polls = outcome.polls ?? 1
        result.apply = () => { applyChanges(); result.state = finalState; result.failures = failures; result.apply = undefined }
      } else {
        applyChanges()
      }
      store.mail.actions.unshift(result)
      return actionResult(result)
    },

    'GET /api/actions': ({ query }) => ({
      actions: store.mail.actions.slice(0, query.limit ?? 50).map(action => ({
        id: action.id, kind: action.kind, state: action.state, count: action.count, folder: action.folder ?? null,
        createdAt: action.createdAt, finishedAt: action.createdAt, error: action.error ?? null,
        undoOf: action.undoOf ?? null, undoneBy: action.undoneBy ?? null,
      })),
    }),

    'GET /api/actions/{id}': ({ params }) => {
      const action = findAction(params.id)
      if (action.state === 'running' && action.polls !== undefined && --action.polls <= 0) action.apply?.()
      return actionResult(action)
    },

    'POST /api/actions/{id}/undo': ({ params, body }) => {
      const original = findAction(params.id)
      if (original.undoneBy) throw new FixtureError(409, 'This action was already undone')
      for (const change of original.changes) {
        const found = store.mail.messages.flatMap(m => m.placements).find(p => p.placementId === change.placementId)
        if (found) {
          found.seen = change.before.flags.includes('\\Seen')
          found.flagged = change.before.flags.includes('\\Flagged')
          found.folder = change.before.folder
          found.folderId = change.before.folderId
          found.accountId = change.before.mailAccountId
          found.revision++
        }
      }
      const undo = {
        id: `action-${store.mail.actions.length + 1}`, requestId: body.requestId, state: 'done' as const, failures: [],
        changes: original.changes.map(change => ({ placementId: change.placementId, before: change.after, after: change.before })),
        kind: original.kind, count: original.count, createdAt: Math.floor(store.now / 1000), folder: original.folder, undoOf: original.id,
      }
      original.undoneBy = undo.id
      store.mail.actions.unshift(undo)
      return actionResult(undo)
    },

    'GET /api/mail-queue': ({ query }) => {
      const term = (query.query ?? '').trim().toLowerCase()
      const found = queueRows(store, query.queue).filter(row => !term || `${row.subject} ${row.recipients}`.toLowerCase().includes(term))
      const offset = query.offset ?? 0
      const limit = query.limit ?? 50
      return { messages: found.slice(offset, offset + limit), total: found.length, nextOffset: offset + limit < found.length ? offset + limit : null }
    },

    'GET /api/drafts': () => {
      settleDrafts()
      const rows = store.mail.drafts.filter(d => d.state !== 'sent').map(d => ({
        id: d.id, mailAccountId: d.mailAccountId ?? null, recipients: d.to, revision: d.revision,
        sendAt: d.sendAt ?? null, state: d.state, subject: d.subject, updatedAt: d.updatedAt,
        error: d.error ?? null, warning: d.warning ?? null,
      }))
      return { drafts: rows, total: rows.length, nextOffset: null }
    },

    'POST /api/drafts': ({ body }) => {
      const hit = body.placementId ? byPlacementId(body.placementId) : undefined
      const source = hit?.msg
      const mode = body.mode ?? 'new'
      const sender = source ? senderString(source) : ''
      const dateStr = source?.sentAt != null ? new Date(source.sentAt * 1000).toISOString().slice(0, 10) : ''
      const quoted = source ? `\n\nOn ${dateStr}, ${sender} wrote:\n` + source.text.split('\n').map(line => '> ' + line).join('\n') : ''
      const draft: Schemas['Draft'] = {
        id: body.id ?? `draft-${store.mail.drafts.length + 1}`,
        revision: 1,
        state: 'draft',
        messageId: `<draft-${store.mail.drafts.length + 1}@postroom.example>`,
        mailAccountId: body.mailAccountId ?? hit?.placement.accountId ?? store.mail.accounts[0]?.id ?? null,
        updatedAt: store.now,
        to: mode === 'reply' || mode === 'reply-all' ? [sender] : [],
        cc: mode === 'reply-all' && source ? source.addresses.filter(a => a.role === 'to' || a.role === 'cc').map(a => a.address) : [],
        bcc: [],
        subject: source ? (mode === 'forward' ? 'Fwd: ' : 'Re: ') + source.subject.replace(/^(Re|Fwd):\s*/i, '') : '',
        text: quoted,
        attachments: [],
        attachmentIds: [],
        references: [],
        inReplyTo: source?.messageId ?? null,
        mirrorStatus: 'unavailable',
      }
      store.mail.drafts.unshift(draft)
      return draft
    },

    'GET /api/drafts/{id}': ({ params }) => { settleDrafts(); return findDraft(params.id) },

    'PUT /api/drafts/{id}': ({ params, body }) => {
      const draft = findDraft(params.id)
      if (body.revision !== draft.revision) throw new FixtureError(409, 'The draft changed elsewhere')
      if (draft.state !== 'draft') throw new FixtureError(409, 'The draft is already sending')
      const kept = body.attachmentIds ?? draft.attachmentIds ?? []
      Object.assign(draft, {
        to: body.to, cc: body.cc ?? [], bcc: body.bcc ?? [], subject: body.subject, text: body.text,
        references: body.references ?? draft.references, inReplyTo: body.inReplyTo !== undefined ? body.inReplyTo : draft.inReplyTo,
        attachmentIds: kept, attachments: draft.attachments.filter(file => kept.includes(file.id)),
        revision: draft.revision + 1, updatedAt: store.now,
      })
      return draft
    },

    'POST /api/drafts/{id}/attachments': ({ params, body }) => {
      const draft = findDraft(params.id)
      if (draft.state !== 'draft') throw new FixtureError(409, 'The draft is already sending')
      const size = Math.floor(body.base64.replace(/=+$/, '').length * 3 / 4)
      if (size > 10 * 1024 * 1024) throw new FixtureError(400, `${body.filename} exceeds the 10 MB attachment limit.`)
      const file = { id: `attachment-${draft.id}-${draft.attachments.length + 1}`, filename: body.filename, contentType: body.contentType, size }
      draft.attachments = [...draft.attachments, file]
      return file
    },

    'PUT /api/drafts/{id}/account': ({ params, body }) => {
      const draft = findDraft(params.id)
      Object.assign(draft, { mailAccountId: body.mailAccountId, revision: draft.revision + 1 })
      return draft
    },

    'POST /api/drafts/{id}/mirror': ({ params }) => {
      const draft = findDraft(params.id)
      return { id: draft.id, mirrorStatus: draft.mirrorStatus ?? 'unavailable', queued: false, revision: draft.revision }
    },

    'DELETE /api/drafts/{id}': ({ params }) => {
      store.mail.drafts = store.mail.drafts.filter(d => d.id !== params.id)
      return { discarded: true }
    },

    'POST /api/drafts/{id}/send': ({ params, body }) => {
      const draft = findDraft(params.id)
      if (body.revision !== draft.revision) throw new FixtureError(409, 'The draft changed elsewhere')
      if (!draft.to.length) throw new FixtureError(400, 'Add at least one recipient')
      Object.assign(draft, { state: 'queued', sendAt: Date.now() + sendDelay * 1000, revision: draft.revision + 1 })
      return draft
    },

    'POST /api/drafts/{id}/cancel': ({ params }) => {
      settleDrafts()
      const draft = findDraft(params.id)
      if (draft.state !== 'queued') throw new FixtureError(409, 'The message was already sent')
      Object.assign(draft, { state: 'draft', sendAt: null, revision: draft.revision + 1 })
      return draft
    },

    'GET /api/files': ({ query }) => {
      const kindOf = (type: string, name: string): Schemas['MailFileKind'] =>
        type === 'application/pdf' ? 'pdf' : type.startsWith('image/') ? 'image' : /sheet|excel|csv/.test(type) ? 'spreadsheet'
          : /zip|tar|gzip|compressed/.test(type) ? 'archive' : /word|document|text|rtf/.test(type) || /\.(docx?|txt|md)$/i.test(name) ? 'document' : 'other'
      const term = (query.query ?? '').toLowerCase()
      let files: Schemas['MailFile'][] = store.mail.messages.flatMap(m => m.placements.flatMap(p =>
        m.attachments.filter(a => !a.inline).map(a => {
          const sent = roleOf(store, p) === 'sent'
          const sec = p.sentAt ?? m.sentAt
          const date = sec != null ? new Date(sec * 1000).toISOString() : null
          return {
            contentType: a.contentType, date, filename: a.filename, folder: p.folder, part: a.part,
            kind: kindOf(a.contentType, a.filename), accountId: p.accountId, messageId: m.id, placementId: p.placementId,
            recipients: formatAddresses(m.addresses), sender: senderString(m), sent, size: a.size, subject: m.subject,
          }
        })))
      files = files.filter(f => (!term || `${f.filename} ${f.subject} ${f.sender}`.toLowerCase().includes(term))
        && (!query.kind || f.kind === query.kind) && (!query.folder || f.folder === query.folder)
        && (!query.accountId || f.accountId === query.accountId)
        && (!query.direction || (query.direction === 'sent') === f.sent)
        && (!query.person || `${f.sender} ${f.recipients}`.toLowerCase().includes(query.person.toLowerCase())))
      const sort = query.sort ?? 'date'
      const sign = query.order === 'asc' ? 1 : -1
      files.sort((a, b) => sign * (sort === 'name' ? a.filename.localeCompare(b.filename) : sort === 'size' ? a.size - b.size : (a.date ?? '').localeCompare(b.date ?? '')))
      const offset = query.offset ?? 0
      const limit = query.limit ?? 50
      return { files: files.slice(offset, offset + limit), total: files.length, offset, limit }
    },

    'POST /api/messages/tags': ({ body }) => {
      const definition = store.mail.tags.find(t => t.id === body.tagId)
      if (!definition) throw new FixtureError(404, 'Tag not found')
      let updated = 0
      for (const id of body.messageIds) {
        const mail = byId(id)
        const current = mail.tags.find(t => t.id === body.tagId)
        if (body.action === 'apply' || body.action === 'accept') {
          const accepted = { ...applied(definition, store.now), source: current?.source ?? 'manual' as const, score: current?.score ?? null, model: current?.model ?? null }
          mail.tags = current ? mail.tags.map(t => t.id === body.tagId ? accepted : t) : [...mail.tags, accepted]
        } else if (body.action === 'reject' && current) {
          mail.tags = mail.tags.map(t => t.id === body.tagId ? { ...t, state: 'rejected' as const } : t)
        } else {
          mail.tags = mail.tags.filter(t => t.id !== body.tagId)
        }
        updated++
      }
      return { updated }
    },
  }
}
