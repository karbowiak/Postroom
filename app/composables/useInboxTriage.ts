import { ref } from 'vue'
import type { MailTriageStatus } from '~/types/api'
import { mailUndoFailed, type MailUndoResult } from '../../shared/mail'
import { requestErrorMessage } from '~/utils/request-error'

export type TriageScope = MailTriageStatus['scope']
/** What the confirmation names: a day ("Today") and, for a bundle, its tag. */
export type TriageTarget = { day: string; dayLabel: string; bundle?: string }

type Phase = 'loading' | 'review' | 'running' | 'done' | 'error'

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString('en-GB')} ${count === 1 ? one : many}`

/** "Archive 12 unstarred messages from Today", or with the bundle: "… Purchases messages …". */
export function triageLabel(count: number, target: TriageTarget) {
  const kind = target.bundle ? `${target.bundle} ${count === 1 ? 'message' : 'messages'}` : null
  const what = kind
    ? `${count.toLocaleString('en-GB')} unstarred ${kind}`
    : plural(count, 'unstarred message')
  return `Archive ${what} from ${target.dayLabel}`
}

/** The toast line after a run, such as "11 archived · 1 changed since review". */
export function triageOutcome(
  status: Pick<MailTriageStatus, 'archived' | 'skipped' | 'failed' | 'uncertain'>,
) {
  return [
    `${status.archived.toLocaleString('en-GB')} archived`,
    status.skipped ? `${status.skipped.toLocaleString('en-GB')} changed since review` : '',
    status.failed ? `${status.failed.toLocaleString('en-GB')} failed` : '',
    status.uncertain ? `${status.uncertain.toLocaleString('en-GB')} waiting for the server` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

const statusCode = (error: unknown) =>
  typeof error === 'object' && error && 'statusCode' in error ? Number(error.statusCode) : undefined

/**
 * Mark all done: the server snapshots the exact messages at preview, and the confirmation archives
 * only those, in batches of up to 100. Undo reverses the confirmed batches.
 */
export function useInboxTriage(onChanged: () => Promise<unknown>) {
  const toast = useToast()
  const open = ref(false)
  const phase = ref<Phase>('loading')
  const status = ref<MailTriageStatus | null>(null)
  const target = ref<TriageTarget | null>(null)
  const error = ref('')
  let session = 0

  async function preview(scope: TriageScope, about: TriageTarget) {
    const current = ++session
    target.value = about
    status.value = null
    error.value = ''
    phase.value = 'loading'
    open.value = true
    try {
      const result = await $fetch<MailTriageStatus>('/api/mail/triage/preview', {
        method: 'POST',
        body: scope,
      })
      if (current !== session) return
      status.value = result
      phase.value = 'review'
    } catch (cause) {
      if (current !== session) return
      error.value = requestErrorMessage(cause, 'Could not review this day. Try again.')
      phase.value = 'error'
    }
  }

  async function runBatch(id: string, batch: number) {
    try {
      return await $fetch<MailTriageStatus>(`/api/mail/triage/${id}/execute`, {
        method: 'POST',
        body: { batch },
        retry: 0,
      })
    } catch (cause) {
      // 409: another request runs this batch, or it finished. Read the status and continue from there.
      if (statusCode(cause) !== 409) throw cause
      await new Promise(resolve => setTimeout(resolve, 1000))
      return await $fetch<MailTriageStatus>(`/api/mail/triage/${id}`)
    }
  }

  async function confirm() {
    const current = status.value
    if (!current || phase.value !== 'review') return
    phase.value = 'running'
    error.value = ''
    let latest = current
    try {
      while (latest.nextBatch !== null) {
        latest = await runBatch(latest.id, latest.nextBatch)
        status.value = latest
        if (latest.expired) throw new Error('The archive review expired. Review the day again.')
      }
    } catch (cause) {
      error.value = requestErrorMessage(cause, 'Archive stopped. Continue to try the rest again.')
    } finally {
      phase.value = error.value ? 'error' : 'done'
      await onChanged().catch(() => {})
      if (latest.undoActionIds.length) offerUndo(latest)
    }
  }

  function offerUndo(result: MailTriageStatus) {
    // One stable request ID per batch, so a retried Undo cannot apply twice.
    const requests = result.undoActionIds.map(id => ({ id, requestId: crypto.randomUUID() }))
    const notification = toast.add({
      title: triageOutcome(result),
      description: target.value ? `From ${target.value.dayLabel}` : undefined,
      icon: 'i-lucide-archive',
      progress: false,
      duration: 12000,
      actions: [{ label: 'Undo', onClick: () => void undo(requests, notification.id) }],
    })
  }

  async function undo(requests: { id: string; requestId: string }[], notification: string | number) {
    let failed = 0
    try {
      for (const { id, requestId } of requests) {
        const outcome = await $fetch<MailUndoResult>(`/api/mail/actions/${id}/undo`, {
          method: 'POST',
          body: { requestId },
        })
        if (mailUndoFailed(outcome)) failed++
      }
      toast.remove(notification)
      toast.add({
        title: failed ? 'Some messages could not be moved back' : 'Archive undone',
        description: failed
          ? 'Messages that changed since Archive stay where they are. See Activity.'
          : undefined,
        icon: 'i-lucide-undo-2',
        color: failed ? 'warning' : undefined,
        progress: false,
      })
    } catch (cause) {
      toast.add({ title: requestErrorMessage(cause, 'Could not undo this archive.', true), color: 'error' })
    } finally {
      await onChanged().catch(() => {})
    }
  }

  /** Continue after an interrupted run, with the same reviewed snapshot. */
  async function resume() {
    const current = status.value
    if (!current) return
    try {
      status.value = await $fetch<MailTriageStatus>(`/api/mail/triage/${current.id}`)
      phase.value = 'review'
      error.value = ''
      await confirm()
    } catch (cause) {
      error.value = requestErrorMessage(cause, 'Could not continue. Review the day again.')
    }
  }

  function close() {
    session++
    open.value = false
  }

  return { open, phase, status, target, error, preview, confirm, resume, close }
}
