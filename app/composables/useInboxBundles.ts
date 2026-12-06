import { ref } from 'vue'
import type { BundleMemberPage, GroupedMailMessage } from '~/types/api'
import { bundleKey } from '~/utils/inbox-cards'
import { requestErrorMessage } from '~/utils/request-error'

/** The mailbox and list filters a grouped page and its bundle expansions share. */
export type InboxScope = {
  folder?: string
  mailAccountId?: number
  unread?: true
  flagged?: true
  hasAttachments?: true
  tagId?: number
}

export type BundleExpansion = {
  day: string
  tagId: number
  messages: GroupedMailMessage[]
  nextCursor: string | null
  loading: boolean
  error: string
}

type Request = <T>(url: string, options: { query: Record<string, unknown> }) => Promise<T>

/**
 * Open bundles and their member pages. Expanding only reads: it never changes flags. Open bundles
 * stay open across refreshes of the same scope and reload their first page.
 */
export function useInboxBundles(scope: () => InboxScope, request: Request) {
  const open = ref(new Map<string, BundleExpansion>())

  async function fetchPage(entry: BundleExpansion, cursor?: string) {
    entry.loading = true
    entry.error = ''
    try {
      const page = await request<BundleMemberPage>('/api/mail/grouped/members', {
        query: { ...scope(), day: entry.day, bundleTagId: entry.tagId, cursor },
      })
      entry.messages = cursor ? [...entry.messages, ...page.messages] : page.messages
      entry.nextCursor = page.nextCursor
    } catch (error) {
      entry.error = requestErrorMessage(error, 'Could not load this bundle. Try again.')
    } finally {
      entry.loading = false
    }
  }

  function expansion(day: string, tagId: number) {
    return open.value.get(bundleKey(day, tagId))
  }

  async function toggle(day: string, tagId: number) {
    const key = bundleKey(day, tagId)
    if (open.value.delete(key)) return
    open.value.set(key, { day, tagId, messages: [], nextCursor: null, loading: true, error: '' })
    await fetchPage(open.value.get(key)!)
  }

  async function more(day: string, tagId: number) {
    const entry = expansion(day, tagId)
    if (entry?.nextCursor && !entry.loading) await fetchPage(entry, entry.nextCursor)
  }

  /** Reload open bundles that are still on the page; close the rest. */
  async function refresh(present: (day: string, tagId: number) => boolean) {
    for (const [key, entry] of open.value) if (!present(entry.day, entry.tagId)) open.value.delete(key)
    await Promise.all([...open.value.values()].map(entry => fetchPage(entry)))
  }

  function reset() {
    open.value.clear()
  }

  return { open, expansion, toggle, more, refresh, reset }
}
