// Mark-all-done / batch-archive triage workflow extracted from state/mailCards.ts.
import { batch, signal } from 'nsh'
import type { Accessor } from 'nsh'
import { errorMessage, isStatus } from '../api/errors'
import { waitForMailAction } from '../data/mailActions'
import { inboxDayLabel, triageOutcome } from '../data/mailCards'
import type { InboxBundle, InboxDay, MailTriageStatus, TriageScope, TriageTarget } from '../data/mailCards'
import { requestId } from './core'
import type { WorkspaceCore } from './core'
import type { CardsScope } from './mailCards'
import { mailActionInvalidations } from './shared'

export type TriagePhase = 'loading' | 'review' | 'running' | 'done' | 'error'

export function createMailTriage(core: WorkspaceCore, scope: Accessor<CardsScope>) {
  const { api, queries } = core
  const open = signal(false)
  const phase = signal<TriagePhase>('loading')
  const status = signal<MailTriageStatus | null>(null)
  const target = signal<TriageTarget | null>(null)
  const error = signal('')
  let session = 0

  const refresh = () => Promise.all(mailActionInvalidations.map(key => queries.invalidate(key)))

  function triageScope(day: string): TriageScope {
    const s = scope()
    // The review's day boundaries follow the zone the cards were grouped in.
    return {
      day, timeZone: s.timeZone, ...(s.accountId ? { mailAccountId: s.accountId } : {}), ...(s.tagId ? { tagId: s.tagId } : {}),
      ...(s.unread ? { unread: true } : {}), ...(s.flagged ? { flagged: true } : {}), ...(s.hasAttachments ? { hasAttachments: true } : {}),
    }
  }

  async function preview(body: TriageScope, about: TriageTarget) {
    const current = ++session
    batch(() => { target.set(about); status.set(null); error.set(''); phase.set('loading'); open.set(true) })
    try {
      const result = await api.post('/api/triage', { body })
      if (current !== session) return
      batch(() => { status.set(result); phase.set('review') })
    } catch (cause) {
      if (current !== session) return
      batch(() => { error.set(errorMessage(cause, 'Could not review this day. Try again.')); phase.set('error') })
    }
  }

  /** Mark all done for a day: review Archive for its unstarred messages. */
  const markDay = (day: InboxDay) => preview(triageScope(day.day), { day: day.day, dayLabel: inboxDayLabel(day.day, core.now()) })

  /** Archive a bundle: review Archive for its members on that day. */
  const archiveBundle = (day: InboxDay, bundle: InboxBundle) => {
    const { tagId: _tag, ...rest } = triageScope(day.day)
    return preview({ ...rest, bundleTagId: bundle.tag.id }, { day: day.day, dayLabel: inboxDayLabel(day.day, core.now()), bundle: bundle.tag.name })
  }

  async function runBatch(id: string, next: number) {
    try {
      return await api.post('/api/triage/{id}/batches', { params: { id }, body: { batch: next } })
    } catch (cause) {
      // 409: another request runs this batch, or it finished. Read the status and continue from there.
      if (!isStatus(cause, 409)) throw cause
      await new Promise(resolve => setTimeout(resolve, 1000))
      return await api.get('/api/triage/{id}', { params: { id } })
    }
  }

  async function confirm() {
    const current = status()
    if (!current || phase() !== 'review') return
    batch(() => { phase.set('running'); error.set('') })
    let latest = current
    let conflicts = 0
    try {
      while (latest.nextBatch != null) {
        const prev = latest.nextBatch
        latest = await runBatch(latest.id, latest.nextBatch)
        status.set(latest)
        if (latest.expired) throw new Error('The archive review expired. Review the day again.')
        if (latest.nextBatch === prev) {
          if (++conflicts >= 5) throw new Error('The archive review could not advance. Try again.')
        } else {
          conflicts = 0
        }
      }
    } catch (cause) {
      error.set(errorMessage(cause, 'Archive stopped. Continue to try the rest again.'))
    } finally {
      phase.set(error() ? 'error' : 'done')
      await refresh().catch(() => {})
      if (latest.undoActionIds.length) offerUndo(latest)
    }
  }

  function offerUndo(result: MailTriageStatus) {
    // One stable request ID per batch, so a retried Undo cannot apply twice.
    const requests = result.undoActionIds.map(id => ({ id, requestId: requestId() }))
    const about = target()
    core.toasts.notify({
      title: triageOutcome(result), description: about ? `From ${about.dayLabel}` : undefined, tone: 'neutral',
      action: { label: 'Undo', run: () => void undo(requests) },
    }, 12000)
  }

  async function undo(requests: { id: string; requestId: string }[]) {
    let failed = 0
    try {
      for (const request of requests) {
        let outcome = await api.post('/api/actions/{id}/undo', { params: { id: request.id }, body: { requestId: request.requestId } })
        if (outcome.state === 'running') {
          const latest = await waitForMailAction(() => api.get('/api/actions/{id}', { params: { id: outcome.id } }))
          if (!latest) { failed++; continue }
          outcome = latest
        }
        if (outcome.state !== 'done' || outcome.failures.length) failed++
      }
      core.toasts.notify(failed
        ? { title: 'Some messages could not be moved back', description: 'Messages that changed since Archive stay where they are. See Activity.', tone: 'warning' }
        : { title: 'Archive undone', tone: 'neutral' })
    } catch (cause) {
      core.toasts.notify({ title: errorMessage(cause, 'Could not undo this archive.'), tone: 'error' })
    } finally {
      await refresh().catch(() => {})
    }
  }

  /** Continue after an interrupted run, with the same reviewed snapshot. */
  async function resume() {
    const current = status()
    if (!current) return
    try {
      status.set(await api.get('/api/triage/{id}', { params: { id: current.id } }))
      batch(() => { phase.set('review'); error.set('') })
      await confirm()
    } catch (cause) {
      error.set(errorMessage(cause, 'Could not continue. Review the day again.'))
    }
  }

  function close() {
    session++
    open.set(false)
  }

  return { open, phase, status, target, error, markDay, archiveBundle, confirm, resume, close }
}
