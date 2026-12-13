// Composer state, drafts, autosave, attachments, send, and discard lifecycle.
import { batch, cleanup, context, effect, Picker, signal, untracked } from 'nsh'
import type { Schemas } from '../api/client'
import { errorMessage } from '../api/errors'
import { toMillis } from '../data/format'
import { splitRecipients } from '../data/mail'
import type { WorkspaceCore } from './core'

export type DraftTarget = { placementId: number; accountId?: number | null }

type Mode = Schemas['Mode']
const list = splitRecipients

/** The reference's attachment limit per file. */
export const attachmentLimit = 10 * 1024 * 1024

/** Standard base64 of bytes, in chunks so large files do not overflow the argument list. */
function base64(bytes: Uint8Array) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary)
}

export function createComposer(core: WorkspaceCore) {
  const { api, queries, toasts } = core
  const open = signal(false)
  const draft = signal<Schemas['Draft'] | null>(null)
  const to = signal('')
  const cc = signal('')
  const bcc = signal('')
  const showCc = signal(false)
  const showBcc = signal(false)
  const subject = signal('')
  const text = signal('')
  const account = signal<number | null>(null)
  const status = signal<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const busy = signal(false)
  /** The draft is loading from the server: the reference's "Opening draft…". */
  const loading = signal(false)
  const attachments = signal<Schemas['AttachmentSummary'][]>([])
  const uploading = signal(false)
  const confirmDiscard = signal(false)
  let dirty = false
  let session = 0
  let savingPromise: Promise<Schemas['Draft'] | null> | null = null
  const composeSettings = core.shared.compose(() => open())
  /** Draft writes that change the Drafts or Outbox lists also refresh the sidebar counts (GET /api/status `mail.queues`). */
  const refreshQueues = () => Promise.all([queries.invalidate(['mail', 'drafts']), queries.invalidate(['status'])])
  const loadSignature = async () => {
    const cached = composeSettings.data()
    if (cached) return cached.signature ?? ''
    try { return (await api.get('/api/configuration/mail/compose')).signature ?? '' } catch { return '' }
  }

  function load(next: Schemas['Draft'], isDirty = false) {
    batch(() => {
      draft.set(next)
      to.set(next.to.join(', '))
      cc.set((next.cc ?? []).join(', '))
      bcc.set((next.bcc ?? []).join(', '))
      showCc.set(Boolean(next.cc?.length))
      showBcc.set(Boolean(next.bcc?.length))
      subject.set(next.subject)
      text.set(next.text)
      account.set(next.mailAccountId ?? null)
      // Only the files the message includes; the server deletes other uploads on a later save.
      attachments.set((next.attachments ?? []).filter(file => next.attachmentIds?.includes(file.id)))
      status.set('idle')
      confirmDiscard.set(false)
      loading.set(false)
    })
    dirty = isDirty
  }

  /** Clears the form and shows the composer with "Opening draft…" while the draft loads. */
  function opening() {
    const ticket = ++session
    dirty = false
    batch(() => {
      draft.set(null)
      to.set(''); cc.set(''); bcc.set(''); subject.set(''); text.set('')
      attachments.set([])
      showCc.set(false); showBcc.set(false); confirmDiscard.set(false)
      status.set('idle')
      loading.set(true)
      open.set(true)
    })
    return ticket
  }

  /**
   * Starts a draft: new, or a reply or forward of `target`. `prefill` sets the recipients and
   * subject of a new message (a mailto link). A new message starts with the signature, as in the reference.
   */
  async function start(mode: Mode = 'new', target?: DraftTarget, prefill: { to?: string[]; subject?: string } = {}) {
    const ticket = opening()
    try {
      const [created, sig] = await Promise.all([
        api.post('/api/drafts', { body: { mode, placementId: target?.placementId ?? null, mailAccountId: target?.accountId ?? null } }),
        mode === 'new' ? loadSignature() : Promise.resolve(''),
      ])
      if (ticket !== session) return
      const hasPrefill = Boolean(prefill.to?.length || prefill.subject)
      const initial: Schemas['Draft'] = {
        ...created,
        to: prefill.to?.length ? prefill.to : created.to,
        subject: prefill.subject ?? created.subject,
        text: sig && !created.text.trim() ? `\n\n-- \n${sig}` : created.text,
      }
      load(initial, hasPrefill)
      void refreshQueues()
    } catch (error) {
      if (ticket !== session) return
      batch(() => { open.set(false); loading.set(false) })
      toasts.notify({ title: 'Could not start a message', description: errorMessage(error), tone: 'error' })
    }
  }

  /** Opens an existing draft. */
  async function edit(id: string) {
    const ticket = opening()
    try {
      const loaded = await api.get('/api/drafts/{id}', { params: { id } })
      if (ticket !== session) return
      load(loaded)
    } catch (error) {
      if (ticket !== session) return
      batch(() => { open.set(false); loading.set(false) })
      toasts.notify({ title: 'Could not open the draft', description: errorMessage(error), tone: 'error' })
    }
  }

  /** Recipients across To, Cc and Bcc: Send needs at least one. */
  const recipientCount = () => list(to()).length + list(cc()).length + list(bcc()).length

  async function attach() {
    let picked: Awaited<ReturnType<typeof Picker.pickFiles>>
    try {
      picked = await Picker.pickFiles({ multiple: true, maxSize: attachmentLimit })
    } catch (error) {
      toasts.notify({ title: 'Could not open the file picker', description: errorMessage(error), tone: 'error' })
      return
    }
    if (!picked.length) return
    uploading.set(true)
    try {
      dirty = true
      let current = await save()
      for (const file of picked) {
        if (!current) return
        if (file.status === 'tooLarge' || !file.file || file.size > attachmentLimit) throw new Error(`${file.name} exceeds the 10 MB attachment limit.`)
        const bytes = new Uint8Array(await file.file.arrayBuffer())
        const added = await api.post('/api/drafts/{id}/attachments', { params: { id: current.id }, body: {
          filename: file.name, contentType: file.type || 'application/octet-stream', base64: base64(bytes),
        } })
        attachments.set([...attachments(), added])
        dirty = true
        current = await save()
      }
    } catch (error) {
      toasts.notify({ title: 'Could not attach this file', description: errorMessage(error), tone: 'error' })
    } finally {
      uploading.set(false)
    }
  }

  async function removeAttachment(id: string) {
    attachments.set(attachments().filter(file => file.id !== id))
    dirty = true
    await save().catch(() => {})
  }

  async function save(): Promise<Schemas['Draft'] | null> {
    if (savingPromise) {
      await savingPromise.catch(() => {})
      if (dirty) return save()
      return draft()
    }
    const current = draft()
    if (!current || !dirty) return current
    dirty = false
    status.set('saving')
    const run = (async () => {
      try {
        const saved = await api.put('/api/drafts/{id}', { params: { id: current.id }, body: {
          revision: current.revision, to: list(to()), cc: list(cc()), bcc: list(bcc()), subject: subject(), text: text(),
          attachmentIds: attachments().map(file => file.id), references: current.references ?? [], inReplyTo: current.inReplyTo ?? null,
        } })
        draft.set(saved)
        status.set('saved')
        void queries.invalidate(['mail', 'drafts'])
        return saved
      } catch (error) {
        dirty = true
        status.set('error')
        throw error
      } finally {
        savingPromise = null
      }
    })()
    savingPromise = run
    return run
  }

  // Saves 700 ms after the last edit, as the reference's autosave does.
  effect(() => {
    to(); cc(); bcc(); subject(); text()
    if (!untracked(open) || untracked(loading)) return
    dirty = true
    const timer = setTimeout(() => void save().catch(() => {}), 700)
    cleanup(() => clearTimeout(timer))
  })

  async function changeAccount(id: number) {
    const prev = account()
    try {
      const current = await save()
      if (!current) return
      account.set(id)
      draft.set(await api.put('/api/drafts/{id}/account', { params: { id: current.id }, body: { mailAccountId: id, revision: current.revision } }))
    } catch (error) {
      account.set(prev)
      toasts.notify({ title: 'Could not change account', description: errorMessage(error), tone: 'error' })
    }
  }

  async function sendNow() {
    if (!recipientCount()) return
    busy.set(true)
    try {
      dirty = true
      const current = await save()
      if (!current) return
      const queued = await api.post('/api/drafts/{id}/send', { params: { id: current.id }, body: { revision: current.revision } })
      open.set(false)
      void refreshQueues()
      const names = [...list(to()), ...list(cc()), ...list(bcc())]
      const title = names.length > 2 ? `Sending to ${names[0]} and ${names.length - 1} more` : `Sending to ${names.join(' and ')}`
      toasts.notify({ title, tone: 'success', action: { label: 'Undo', run: () => void undoSend(queued.id) } })
      const wait = Math.max(0, (toMillis(queued.sendAt) ?? 0) - Date.now()) + 300
      setTimeout(() => void Promise.all([queries.invalidate(['mail']), queries.invalidate(['status'])]), wait)
    } catch (error) {
      toasts.notify({ title: 'Could not send', description: errorMessage(error), tone: 'error' })
    } finally {
      busy.set(false)
    }
  }

  async function undoSend(id: string) {
    try {
      load(await api.post('/api/drafts/{id}/cancel', { params: { id } }))
      void refreshQueues()
      open.set(true)
    } catch (error) {
      toasts.notify({ title: 'Could not undo', description: errorMessage(error), tone: 'error' })
    }
  }

  async function discard() {
    const current = draft()
    confirmDiscard.set(false)
    if (!current) { session++; open.set(false); return }
    try {
      await api.delete('/api/drafts/{id}', { params: { id: current.id }, query: { revision: current.revision } })
      open.set(false)
      draft.set(null)
      void refreshQueues()
      toasts.notify({ title: 'Draft discarded', tone: 'neutral' })
    } catch (error) {
      toasts.notify({ title: 'Could not discard draft', description: errorMessage(error), tone: 'error' })
    }
  }

  async function close() {
    if (loading()) { session++; open.set(false); loading.set(false); return }
    let ok = true
    try { await save() } catch { ok = false }
    open.set(false)
    if (ok && draft() && (to() || subject() || text().trim())) toasts.notify({ title: 'Draft saved', tone: 'neutral' })
    else if (!ok) toasts.notify({ title: 'Could not save draft', tone: 'error' })
  }

  return {
    open, draft, to, cc, bcc, showCc, showBcc, subject, text, account, status, busy, loading, attachments, uploading, confirmDiscard,
    recipientCount, start, edit, attach, removeAttachment, sendNow, discard, close, changeAccount,
  }
}

export type Composer = ReturnType<typeof createComposer>
export const ComposerContext = context<Composer | null>(null)

export function useComposer() {
  const composer = ComposerContext()
  if (!composer) throw new Error('useComposer() needs a ComposerContext.Provider')
  return { open: (mode: Mode = 'new', target?: DraftTarget, prefill?: { to?: string[]; subject?: string }) => void composer.start(mode, target, prefill), composer }
}
