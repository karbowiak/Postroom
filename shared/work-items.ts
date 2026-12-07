/** The kinds of small background work drained in batches (see server/lib/work-items.ts). */
export const workKinds = ['embed', 'classify', 'mirror', 'notify', 'card'] as const
export type WorkKind = (typeof workKinds)[number]

/** One kind's work for Activity: how much there is, when it moves next, and what went wrong. */
export type WorkSummary = {
  kind: WorkKind
  /** Unfinished items now; done and cancelled ones over the last 24 hours. */
  counts: {
    waiting: number
    running: number
    retrying: number
    failed: number
    done: number
    cancelled: number
  }
  /** When the earliest waiting item may run (in the past: it is due now). */
  nextAt: number | null
  /** When the oldest unfinished item was added. */
  oldestAt: number | null
  /** The latest items that are retrying or failed, newest first. */
  problems: {
    id: number
    state: 'retry' | 'failed'
    /** The message it is about, when it is still indexed. */
    title: string | null
    /** Mirroring: the label being written to the server. */
    label: string | null
    error: string
    attempts: number
    at: number
    retryAt: number | null
  }[]
}
