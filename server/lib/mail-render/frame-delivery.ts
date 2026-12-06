import { randomToken } from '../auth'
import { digest } from '../accounts'
import { createError } from 'h3'
import { frameCsp } from './document'

type PendingFrame = {
  accountId: string
  sessionHash: string
  messageId: number
  document: string
  external: boolean
}

const pending = new Map<string, PendingFrame & { expires: number; remove: () => void }>()
let pendingBytes = 0

/** Hold only the already authorized render, briefly, in the process that produced it. */
export function issueFrame(frame: PendingFrame) {
  const size = Buffer.byteLength(frame.document)
  if (pending.size >= 1024 || pendingBytes + size > 96 * 1024 * 1024) {
    throw createError({ statusCode: 503, message: 'Too many pending mail views. Try again.' })
  }
  const ticket = randomToken()
  const key = digest(ticket)
  const remove = () => {
    clearTimeout(timer)
    if (pending.delete(key)) pendingBytes -= size
  }
  const timer = setTimeout(remove, 60_000)
  timer.unref()
  pendingBytes += size
  pending.set(key, { ...frame, expires: Date.now() + 60_000, remove })
  return `/api/mail/${frame.messageId}/frame?t=${ticket}`
}

export function takeFrame(ticket: unknown, messageId: number, accountId?: string) {
  if (typeof ticket !== 'string' || !/^[\w-]{43}$/.test(ticket)) return
  const frame = pending.get(digest(ticket))
  if (!frame || frame.messageId !== messageId || (accountId !== undefined && frame.accountId !== accountId)) {
    return
  }
  frame.remove()
  if (frame.expires > Date.now()) return frame
}

export function frameHeaders(external: boolean) {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'; ${frameCsp(external)}`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN',
  }
}
