// Dragging mail onto a mailbox on the desktops, the reference's message drag: a card (or the
// selection it belongs to) follows the pointer as a small label, the mailbox under it lights up,
// and dropping files the mail there. nsh has no drag and drop between views, so drops are
// hit-tested against the targets' frames, measured as the drag starts.
import { signal } from 'nsh'
import type { ViewRef } from 'nsh/types'
import type { MailRoute } from '../data/routes'

/** Where mail can be dropped: an account's folder (a move) or a special mailbox (an action). */
export type DropAction = { kind: 'move'; folder: string; mailAccountId: number } | { kind: 'archive' | 'junk' | 'trash' }

interface Target { key: string; label: string; ref: () => ViewRef | undefined; action: DropAction }
interface Frame { key: string; x: number; y: number; width: number; height: number }

export function createMailDrag() {
  const targets = new Map<string, Target>()
  let frames: Frame[] = []
  /** The drag in progress: what moves, where the pointer is and the target under it. */
  const active = signal<{ ids: number[]; label: string; x: number; y: number; over: string | null } | null>(null)

  async function measure() {
    const measured = await Promise.all([...targets.values()].map(async target => {
      try {
        const m = await target.ref()?.measure()
        return m ? { key: target.key, x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height } : null
      } catch {
        return null
      }
    }))
    frames = measured.filter((frame): frame is Frame => !!frame)
  }
  const hit = (x: number, y: number) => frames.find(f => x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height)?.key ?? null

  return {
    active,
    /** A mailbox that takes drops while it is on screen; returns its removal. */
    register(target: Target) {
      targets.set(target.key, target)
      return () => { targets.delete(target.key) }
    },
    start(ids: number[], label: string, x: number, y: number) {
      active.set({ ids, label, x, y, over: null })
      void measure().then(() => { const a = active(); if (a) active.set({ ...a, over: hit(a.x, a.y) }) })
    },
    move(x: number, y: number) {
      const a = active()
      if (a) active.set({ ...a, x, y, over: hit(x, y) })
    },
    /** Ends the drag; returns what was dropped where, or null outside every target. */
    end(): { ids: number[]; target: Target } | null {
      const a = active()
      active.set(null)
      const target = a?.over ? targets.get(a.over) : undefined
      return a && target ? { ids: a.ids, target } : null
    },
    cancel() { active.set(null) },
  }
}

export type MailDrag = ReturnType<typeof createMailDrag>

/** The drop a mailbox route takes, if any: its own folders take moves, Archive, Junk and Deleted take their actions. */
export function dropActionOf(route: MailRoute): DropAction | null {
  if (route.kind === 'collection' && (route.collection === 'archive' || route.collection === 'junk' || route.collection === 'trash')) return { kind: route.collection }
  if (route.kind === 'folder' && route.mailAccountId && route.folder) return { kind: 'move', folder: route.folder, mailAccountId: route.mailAccountId }
  return null
}
