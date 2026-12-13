import { batch, cleanup, computed, effect, platform, signal, untracked } from 'nsh'
import type { Schemas } from '../api/client'
import type { MailActionKind, MailSummary, Placement } from '../api/types'
import { mailAccounts } from '../data/accounts'
import { isStarred, isUnread } from '../data/mail'
import type { MailTab } from '../data/mail'
import { filingActions, mailActionFeedback, mailActionProblem, nextMailAfterFiling, waitForMailAction } from '../data/mailActions'
import { isInboxRoute } from '../data/mailboxes'
import type { MailRoute } from '../data/routes'
import { requestId } from './core'
import type { WorkspaceCore } from './core'
import { createPagedQuery } from './paged'
import { mailActionInvalidations } from './shared'
import { errorMessage, isStatus } from '../api/errors'

export type ActiveMailRow = {
  id: number
  placementId: number
  accountId: number
  folder?: string
  subject: string
  unread: boolean
  starred: boolean
  hasAttachments: boolean
}

export type FolderMutation =
  | { mode: 'create'; path: string; mailAccountId: number; requestId: string }
  | { mode: 'rename'; folderId: number; destination: string; requestId: string }
  | { mode: 'delete'; folderId: number; requestId: string }

/** The reference's default reading delay, used until the setting loads or when it cannot. */
export const markReadDelay = 3
/** Milliseconds the render request waits while the open message changes quickly (j held). */
export const renderDelay = 120
/** Milliseconds between the first reads of a running mail action. */
export const actionPollInterval = 1000

/** The `/api/messages` filters for a mailbox, tab and search, as the reference's useWorkspace built them. */
export function mailQuery(mailbox: MailRoute, tab: MailTab, search: string) {
  return {
    ...(search ? { query: search, mode: 'keyword' as const } : {}),
    ...(!search && mailbox.kind === 'review' ? { review: true } : {}),
    ...(mailbox.tagId ? { tagId: mailbox.tagId } : {}),
    ...(!search && mailbox.kind === 'folder' ? { folder: mailbox.folder ?? 'INBOX' } : {}),
    ...(!search && mailbox.kind === 'collection' ? { collection: mailbox.collection } : {}),
    ...(!search && mailbox.kind === 'keyword' && mailbox.keyword ? { keyword: mailbox.keyword } : {}),
    ...(mailbox.mailAccountId ? { accountId: mailbox.mailAccountId } : {}),
    ...(tab === 'unread' ? { unread: true } : tab === 'starred' ? { flagged: true } : tab === 'attachments' ? { hasAttachments: true } : {}),
    // The contract allows at most 100 a page; more arrive by `nextOffset`.
    limit: 100,
  }
}

/**
 * Mail state, the counterpart of the reference's useWorkspace mail part. The route holds the
 * mailbox and the open message; the list context (mailbox, tab, search) stays while a message is open.
 */
export function createMailState(core: WorkspaceCore) {
  const { api, queries, route, navigate } = core
  let disposed = false
  cleanup(() => { disposed = true })
  const mailbox = signal<MailRoute>({ kind: 'folder', folder: 'INBOX' })
  const tab = signal<MailTab>('all')
  const search = signal('')

  // A mailbox route becomes the list context. A message route keeps the current one.
  effect(() => {
    const mail = route().mail
    if (route().view === 'mail' && mail && mail.kind !== 'message') untracked(() => mailbox.set(mail))
  })

  /** Mail's own queries load while Mail is on screen; the sidebar and drawer read folders, accounts and tags everywhere. */
  const onMail = () => core.view() === 'mail'
  const folders = core.shared.folders()
  const accountTree = core.shared.accounts()
  const accounts = {
    data: computed(() => accountTree.data() ? mailAccounts(accountTree.data()!) : undefined),
    loading: accountTree.loading,
    fetching: accountTree.fetching,
    error: accountTree.error,
    refetch: accountTree.refetch,
  }
  const tags = core.shared.tags()

  const searching = computed(() => search().trim() !== '')
  const filters = computed(() => mailQuery(mailbox(), tab(), search().trim()))
  const filtersId = computed(() => JSON.stringify(filters()))
  /** Drafts and Outbox are queues with their own view; they load no message list. */
  const queue = computed(() => mailbox().kind === 'queue' && !search().trim() ? mailbox().queue! : null)
  /** Files is a view of its own over every attachment. */
  const files = computed(() => mailbox().kind === 'files' && !search().trim())
  /** The Inbox shows its date list (state/mailCards.ts); every other list and a search show rows. */
  const inboxFolder = computed(() => !searching() && isInboxRoute(mailbox()))
  const classic = computed(() => !inboxFolder())
  const list = queries.query(() => !onMail() || queue() || files() || !classic() ? false : ['mail', 'list', filters()],
    // Each page remembers the filters it was made for: while new filters load, the previous page still shows.
    key => api.get('/api/messages', { query: key[2] as ReturnType<typeof mailQuery> }).then(page => ({ ...page, filtersId: JSON.stringify(key[2]) })),
    { keepPrevious: true })
  // Pages after the first, loaded as the list scrolls. New filters start over; a refresh of the
  // first page (any write, an automatic mark-read) reloads as many pages again, so the list keeps its length.
  const paged = createPagedQuery({
    first: list,
    scopeId: filtersId,
    rows: page => page.messages,
    cursor: page => page.nextOffset,
    matchesScope: (page, id) => page.filtersId === id,
    fetchPage: (offset: number) => api.get('/api/messages', { query: { ...filters(), offset } }),
    reloadOnRefresh: true,
    onLoadMoreError: error => core.toasts.notify({ title: 'Could not load older mail', description: errorMessage(error, ''), tone: 'error' }),
  })
  const visible = computed(() => {
    const pages = paged.pages()
    const first = pages[0] ?? []
    if (pages.length <= 1) return first
    // Between a refresh of the first page and the reload of the rest, a row can sit in both.
    const seen = new Set(first.map(m => m.placementId))
    const rest = pages.slice(1).flat().filter(m => !seen.has(m.placementId) && (seen.add(m.placementId), true))
    return [...first, ...rest]
  })
  const nextOffset = paged.nextCursor
  const { loadMore } = paged

  const readerId = computed(() => route().mail?.kind === 'message' ? route().mail!.id! : null)
  /** The open folder copy's placement ID, when opened from a specific row or card. */
  const focusPlacementId = signal<number | null>(null)
  effect(() => { if (readerId() === null) untracked(() => focusPlacementId.set(null)) })
  /** The open message. Nothing is open until the user picks one, as in the reference. */
  const focusId = computed(() => readerId())
  const message = queries.query(() => focusId() === null ? false : ['mail', 'message', focusId()], key => api.get('/api/messages/{id}', { params: { id: key[2] as number } }))
  /** The open message's conversation, oldest first: the reader's neighbouring messages and its map. */
  const conversation = queries.query(() => focusId() === null ? false : ['mail', 'message', focusId(), 'conversation'],
    key => api.get('/api/messages/{id}/conversation', { params: { id: key[2] as number } }).then(page => page.messages))
  /** The placement corresponding to the open copy of the logical message. */
  const activePlacement = computed<Placement | null>(() => {
    const detail = message.data()
    if (!detail) return null
    const pid = focusPlacementId()
    if (pid !== null) {
      const exact = detail.placements.find(p => p.placementId === pid)
      if (exact) return exact
    }
    const box = mailbox()
    if (box.kind === 'folder') {
      const match = detail.placements.find(p =>
        p.folder.toLowerCase() === (box.folder ?? 'INBOX').toLowerCase()
        && (!box.mailAccountId || p.accountId === box.mailAccountId))
      if (match) return match
    }
    if (box.mailAccountId) {
      const match = detail.placements.find(p => p.accountId === box.mailAccountId)
      if (match) return match
    }
    return detail.placements[0] ?? null
  })
  /**
   * The message the render request is for. It follows the open message, but while the open message
   * changes quickly (j held) it waits until the changes pause for `renderDelay` ms.
   */
  const renderId = signal<number | null>(null)
  let lastFocus = 0
  effect(() => {
    const id = focusId()
    const now = Date.now()
    const quick = now - lastFocus < renderDelay
    lastFocus = now
    if (id === null || !quick || untracked(renderId) === null) { untracked(() => renderId.set(id)); return }
    const timer = setTimeout(() => renderId.set(id), renderDelay)
    cleanup(() => clearTimeout(timer))
  })
  /** Remote content for the open message: the sender's policy (`default`) or allowed this once. Resets with the message. */
  const external = signal<Schemas['External']>('default')
  effect(() => { focusId(); untracked(() => external.set('default')) })
  /**
   * The render endpoint's answer (remote content counts, the sender's policy) and the HTML body,
   * null for a plain-text message.
   */
  const renderedQuery = queries.query(() => renderId() === null ? false : ['mail', 'html', renderId(), external()], async key => {
    const id = key[2] as number
    const placementId = untracked(() => focusPlacementId() ?? activePlacement()?.placementId)
    // Against the backend the web embeds the single-use `frameUrl` in an iframe (MailFrame), so the
    // frame's CSP and Fetch Metadata guard apply; a native host asks for the `native` format, the
    // same document for its own web view (MailDocument). The fixture backend answers a fetch of its
    // frame, and that HTML goes through TextView.
    const native = core.mode !== 'fixtures' && platform.os !== 'web'
    const render = await api.post('/api/messages/{id}/render', {
      params: { id },
      body: { external: key[3] as Schemas['External'], ...(placementId ? { placementId } : {}), ...(native ? { format: 'native' as const } : {}) },
    })
    if (native) return { render, html: null, frame: null, document: render.nativeHtml ?? null }
    if (core.mode !== 'fixtures') return { render, html: null, frame: render.frameUrl ?? null, document: null }
    const token = render.frameUrl?.match(/[?&]t=([^&]+)/)?.[1]
    const body = token ? String(await api.get('/api/messages/{id}/frame', { params: { id }, query: { t: decodeURIComponent(token) } })) : null
    return { render, html: body, frame: null, document: null }
  })
  /** The render of the open message only: while the request waits, nothing from the previous one shows. */
  const rendered = {
    data: () => renderId() === focusId() ? renderedQuery.data() : undefined,
    loading: () => renderId() !== focusId() || renderedQuery.loading(),
    fetching: renderedQuery.fetching,
    error: renderedQuery.error,
    refetch: renderedQuery.refetch,
  }
  const html = { data: () => rendered.data()?.html ?? null, loading: rendered.loading }
  // A refresh of the open message (a /live mail event) keeps its render, so the web's frame does not
  // reload, unless the render fell back for want of the message's source, which a sync may since
  // have brought.
  effect(() => {
    message.data()
    untracked(() => { if (rendered.data()?.render.fallback && !rendered.data()?.frame && !rendered.data()?.document) void renderedQuery.refetch() })
  })
  /** The open message's document for a native host's web view (MailDocument), null elsewhere. */
  const nativeDocument = computed(() => rendered.data()?.document ?? null)
  /**
   * The open message's frame address on the web in API mode (an iframe), null elsewhere. Computed, so
   * readers rebuild the frame only for a new address: its ticket is single-use, and a rebuilt frame
   * with the old one is refused.
   */
  const frame = computed(() => rendered.data()?.frame ?? null)
  const spentFrames = new Set<string>()
  /**
   * A frame view takes its address: true the first time; a second view of it (the reader rebuilt
   * for a new layout) gets false and asks for a new render, whose new address replaces it.
   */
  function claimFrame(src: string) {
    if (!spentFrames.has(src)) { spentFrames.add(src); return true }
    void renderedQuery.refetch()
    return false
  }
  /** Always allows or blocks remote content from the open message's sender (PUT /api/messages/{id}/sender-policy). */
  /** Always allow the open message's sender address, or block every saved entry that allows them. */
  async function senderPolicy(allow: boolean) {
    const id = focusId()
    if (id === null) return
    try {
      const result = await api.put('/api/messages/{id}/sender-policy', { params: { id }, body: { allow } })
      // A block takes back an Allow once, as the reference drops a permissive frame.
      if (!allow) external.set('default')
      void queries.invalidate(['mail', 'html'])
      core.toasts.notify({
        title: allow ? `Remote content allowed for ${result.allowedBy ?? result.senderAddress}` : `Remote content blocked for ${result.senderAddress}`, tone: 'neutral',
      })
    } catch (error) {
      core.toasts.notify({ title: 'Could not change the sender setting', description: errorMessage(error), tone: 'error' })
    }
  }

  /** Optional override for the active visible rows when Cards Inbox replaces the classic list. */
  const cardsSource = signal<(() => ActiveMailRow[] | null) | null>(null)
  function setCardsSource(source: (() => ActiveMailRow[] | null) | null) {
    cardsSource.set(source)
  }
  const activeRows = computed<ActiveMailRow[]>(() => {
    const override = cardsSource()?.()
    if (override) return override
    return visible().map(m => ({
      id: m.id,
      placementId: m.placementId,
      accountId: m.accountId,
      folder: m.folder,
      subject: m.subject,
      unread: isUnread(m),
      starred: isStarred(m),
      hasAttachments: m.attachments.some(a => !a.inline),
    }))
  })
  /** Selected placement IDs for bulk actions. A new list context clears them. */
  const selected = signal<number[]>([])
  const hasSelection = computed(() => selected().length > 0)
  /** Unique logical message IDs corresponding to the selected placement IDs. */
  const selectedMessageIds = computed(() => {
    const byPid = new Map(activeRows().map(row => [row.placementId, row.id]))
    return [...new Set(selected().map(pid => byPid.get(pid)).filter((id): id is number => id !== undefined))]
  })
  const rowForPlacement = (placementId: number) => activeRows().find(row => row.placementId === placementId)
  /** The row a Shift-click range starts from: the last one toggled (by placementId). */
  let anchor: number | null = null
  effect(() => { filters(); untracked(() => { selected.set([]); anchor = null }) })
  function toggleSelected(placementId: number) {
    selected.set(selected().includes(placementId) ? selected().filter(x => x !== placementId) : [...selected(), placementId])
    anchor = placementId
  }
  /**
   * Adds the rows from the anchor (the last toggled or open row) to `placementId` to the selection, as a
   * Shift-click does in the reference's useMailListSelection. `rows` defaults to the active list.
   */
  function selectRange(placementId: number, rows: { placementId: number }[] = activeRows()) {
    const ids = rows.map(row => row.placementId)
    const to = ids.indexOf(placementId)
    const start = anchor ?? focusPlacementId() ?? activeRows().find(r => r.id === focusId())?.placementId ?? null
    const from = start === null ? -1 : ids.indexOf(start)
    if (to < 0) return
    if (from < 0) { toggleSelected(placementId); return }
    const [a, b] = from < to ? [from, to] : [to, from]
    selected.set([...new Set([...selected(), ...ids.slice(a, b + 1)])])
  }
  function selectAll() {
    const ids = activeRows().map(m => m.placementId)
    selected.set(ids.length && ids.every(id => selected().includes(id)) ? [] : ids)
  }
  /** The reference's "Select messages" presets over the active visible rows. */
  function selectWhere(kind: 'all' | 'none' | 'invert' | 'unread' | 'read' | 'flagged' | 'attachments') {
    const rows = activeRows()
    const pick = {
      all: () => true, none: () => false, invert: (m: ActiveMailRow) => !selected().includes(m.placementId),
      unread: (m: ActiveMailRow) => m.unread, read: (m: ActiveMailRow) => !m.unread,
      flagged: (m: ActiveMailRow) => m.starred, attachments: (m: ActiveMailRow) => m.hasAttachments,
    }[kind]
    selected.set(rows.filter(pick).map(m => m.placementId))
  }
  /** Messages with AI suggestions awaiting review, for the list header's Needs review button. */
  const reviewCount = core.shared.reviewCount(onMail)
  /** Show the plain-text version of an HTML message. Resets when another message opens. */
  const textView = signal(false)
  effect(() => { focusId(); untracked(() => textView.set(false)) })

  const refreshed = () => [...mailActionInvalidations]
  const action = queries.mutation(
    (input: { action: MailActionKind; placementIds: number[]; folder?: string; mailAccountId?: number }) =>
      api.post('/api/actions', { body: { ...input, requestId: requestId() } }),
    { invalidates: refreshed },
  )
  const undoAction = queries.mutation(
    (id: string) => api.post('/api/actions/{id}/undo', { params: { id }, body: { requestId: requestId() } }),
    { invalidates: refreshed },
  )
  const tagging = queries.mutation(
    (input: { tagId: number; action: Schemas['TagAction']; messageIds: number[] }) => api.post('/api/messages/tags', { body: input }),
    { invalidates: () => [['mail', 'list'], ['mail', 'message'], ['tags']] },
  )

  /**
   * Runs a mail action on `ids` (placement IDs; default: the active placement), says what changed
   * with an Undo, and after filing the open placement shows its neighbour, as the reference does.
   */
  async function act(kind: MailActionKind, ids?: number[], options: { folder?: string; mailAccountId?: number; quiet?: boolean } = {}) {
    const placementIds = ids ?? (() => {
      const p = activePlacement()
      if (p) return [p.placementId]
      const row = focusId() !== null ? activeRows().find(r => r.id === focusId()) : undefined
      return row ? [row.placementId] : []
    })()
    if (!placementIds.length) return
    const subject = placementIds.length === 1
      ? activeRows().find(m => m.placementId === placementIds[0])?.subject ?? (activePlacement()?.placementId === placementIds[0] ? message.data()?.subject : undefined)
      : undefined
    const open = readerId()
    const openPid = activePlacement()?.placementId ?? focusPlacementId() ?? (open !== null ? activeRows().find(r => r.id === open)?.placementId : undefined)
    const next = open !== null && openPid !== undefined && placementIds.includes(openPid) && filingActions.includes(kind)
      ? nextMailAfterFiling(activeRows(), openPid)
      : undefined
    try {
      let result = await action.run({ action: kind, placementIds, folder: options.folder, mailAccountId: options.mailAccountId })
      if (result.state === 'running') {
        // The backend answered 202 after 10 s: the action continues. Say so, and read it until it ends.
        const working = options.quiet ? null : core.toasts.notify({ title: 'Working…', description: subject, tone: 'neutral' }, 0)
        const finished = await waitForMailAction(() => api.get('/api/actions/{id}', { params: { id: result.id } }), { interval: actionPollInterval, aborted: () => disposed })
          .catch(() => null)
        if (working !== null) core.toasts.dismiss(working)
        if (disposed) return result
        if (!finished) {
          if (!options.quiet) core.toasts.notify({ title: 'Still working', description: 'The action continues on the server. See Activity.', tone: 'warning' })
          return result
        }
        result = finished
        void Promise.all(refreshed().map(key => queries.invalidate(key)))
      }
      const failedIds = new Set(result.failures.map(failure => failure.placementId))
      const applied = result.state === 'done' || result.state === 'partial'
      if (applied) selected.set(selected().filter(id => !placementIds.includes(id) || !filingActions.includes(kind) || failedIds.has(id)))
      if (next !== undefined && applied && (openPid === undefined || !failedIds.has(openPid)) && readerId() === open && core.view() === 'mail') {
        next === null ? close() : openMessage(next.id, next.placementId)
      }
      const problem = mailActionProblem(result)
      if (problem) {
        core.toasts.notify({ title: problem.title, description: problem.description, tone: result.state === 'partial' ? 'warning' : 'error' })
        return result
      }
      if (options.quiet) return result
      const feedback = mailActionFeedback(kind, result, subject)
      const done = result
      core.toasts.notify({
        title: feedback.title, description: feedback.description, tone: 'neutral',
        action: feedback.canUndo ? { label: 'Undo', run: () => void undo(done.id) } : undefined,
      })
      return result
    } catch (error) {
      core.toasts.notify({ title: 'The action did not finish', description: errorMessage(error), tone: 'error' })
    }
  }
  async function undo(id: string) {
    try {
      let result = await undoAction.run(id)
      if (result.state === 'running') {
        const latest = await waitForMailAction(() => api.get('/api/actions/{id}', { params: { id: result.id } }), { interval: actionPollInterval, aborted: () => disposed })
        if (disposed) return
        if (!latest) return core.toasts.notify({ title: 'Still undoing', description: 'The server continues. See Activity.', tone: 'warning' })
        result = latest
        void Promise.all(refreshed().map(key => queries.invalidate(key)))
      }
      const problem = mailActionProblem(result)
      core.toasts.notify(problem ? { title: 'Could not undo everything', description: problem.description, tone: 'warning' } : { title: 'Undone', tone: 'neutral' })
    } catch (error) {
      core.toasts.notify({ title: 'Could not undo', description: errorMessage(error), tone: 'error' })
    }
  }
  /**
   * Creates, renames or deletes a folder (POST /api/folders, PATCH/DELETE /api/folders/{id}).
   * A change still running is read from GET /api/folder-operations/{id} until it ends; one that
   * did not apply throws with the server's reason.
   */
  async function changeFolder(op: FolderMutation) {
    let result = op.mode === 'create'
      ? await api.post('/api/folders', { body: { path: op.path, mailAccountId: op.mailAccountId, requestId: op.requestId } })
      : op.mode === 'rename'
        ? await api.patch('/api/folders/{id}', { params: { id: op.folderId }, body: { destination: op.destination, requestId: op.requestId } })
        : await api.delete('/api/folders/{id}', { params: { id: op.folderId }, query: { requestId: op.requestId } })
    if (result.state === 'running') {
      const latest = await waitForMailAction(() => api.get('/api/folder-operations/{id}', { params: { id: op.requestId } }), { interval: actionPollInterval, aborted: () => disposed })
      if (disposed) return result
      if (!latest) throw new Error('The folder change continues on the server. See Activity.')
      result = latest
    }
    if (result.state === 'failed' || result.state === 'partial' || result.state === 'uncertain') {
      // Part of it may have applied; the caller's refresh runs only after a success.
      void Promise.all([['mail'], ['status']].map(key => queries.invalidate(key)))
      throw new Error(result.error || (result.state === 'uncertain' ? 'The server did not confirm the folder change.' : 'The folder change did not finish.'))
    }
    return result
  }
  /** Applies, accepts, removes or rejects a tag on logical messages (default: the focused one). */
  async function tag(tagId: number, kind: Schemas['TagAction'], ids?: number[]) {
    const messageIds = ids ?? (focusId() === null ? [] : [focusId()!])
    if (!messageIds.length) return
    try {
      await tagging.run({ tagId, action: kind, messageIds })
    } catch (error) {
      core.toasts.notify({ title: 'Could not update tag', description: errorMessage(error), tone: 'error' })
    }
  }

  /**
   * Queues logical messages for AI tag suggestions (POST /api/ai/tagging/queue), the reference's
   * "Suggest tags with AI". A 409 means AI tagging is off.
   */
  async function suggestTags(ids?: number[]) {
    const messageIds = ids ?? (focusId() === null ? [] : [focusId()!])
    if (!messageIds.length) return
    try {
      const result = await api.post('/api/ai/tagging/queue', { body: { messageIds } })
      const n = result.queued
      core.toasts.notify({ title: `${n} ${n === 1 ? 'message' : 'messages'} queued for AI tags`, tone: 'neutral' })
      void queries.invalidate(['activity'])
    } catch (error) {
      if (isStatus(error, 409)) {
        core.toasts.notify({ title: 'AI tagging is off', description: 'Connect an AI provider in Settings → AI provider.', tone: 'neutral' })
      } else {
        core.toasts.notify({ title: 'Could not queue AI tags', description: errorMessage(error), tone: 'error' })
      }
    }
  }

  /** Seconds before an open message counts as read (GET /api/configuration/mail/reading); null turns it off. Until it loads, or when it cannot, the default. */
  const reading = core.shared.reading(onMail)
  // An open placement counts as read after it stays on screen for the reading delay.
  effect(() => {
    const id = readerId()
    const opened = message.data()
    const placement = activePlacement()
    const delay = reading.data() === undefined ? markReadDelay : (reading.data()!.markReadDelay ?? null)
    if (id === null || opened?.id !== id || !placement || placement.seen || delay === null) return
    const timer = setTimeout(() => void act('read', [placement.placementId], { quiet: true }), delay * 1000)
    cleanup(() => clearTimeout(timer))
  })

  function openMessage(id: number, placementId?: number) {
    batch(() => {
      focusPlacementId.set(placementId ?? null)
      navigate({ view: 'mail', mail: { kind: 'message', id } })
    })
  }
  function close() {
    batch(() => {
      focusPlacementId.set(null)
      navigate({ view: 'mail', mail: mailbox() })
    })
  }
  function chooseMailbox(next: MailRoute) {
    batch(() => {
      search.set('')
      tab.set('all')
      navigate({ view: 'mail', mail: next })
    })
  }
  /** Opens the message `delta` rows away from the focused one and returns its index. */
  function step(delta: number) {
    const rows = activeRows()
    if (!rows.length) return -1
    const pid = focusPlacementId()
    const at = pid !== null ? rows.findIndex(m => m.placementId === pid) : rows.findIndex(m => m.id === focusId())
    const index = Math.min(rows.length - 1, Math.max(0, (at < 0 ? -1 : at) + delta))
    const target = rows[index]!
    openMessage(target.id, target.placementId)
    return index
  }

  return {
    mailbox, tab, search, filters, list, visible, activeRows, setCardsSource, nextOffset, loadMore, searching,
    readerId, focusId, focusPlacementId, activePlacement, message, conversation, html, frame, nativeDocument, claimFrame, rendered, external, senderPolicy,
    queue, files, folders, accounts, accountTree, tags, classic, renderId, changeFolder, textView,
    selected, selectedMessageIds, rowForPlacement, hasSelection, toggleSelected, selectRange, selectAll, suggestTags, selectWhere,
    reviewCount, action, act, undo, tag, open: openMessage, close, chooseMailbox, step,
  }
}

export type MailState = ReturnType<typeof createMailState>
