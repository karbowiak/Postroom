import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import type { SearchTarget } from '~/types/search'
import { eventMoment, shortDay } from '~/utils/calendar'
import { mailListDate, mailSender } from '~/utils/mail-presentation'
import type { MailSummary } from '../../shared/mail'
import type { MailSearchResult } from '~/types/api'
import type { calendarEvents, listContacts } from '../../server/lib/dav'
type SearchPage =
  MailSearchResult | Awaited<ReturnType<typeof calendarEvents>> | Awaited<ReturnType<typeof listContacts>>

export type SearchKind = 'mail' | 'contacts' | 'calendar'
export type SearchMode = 'keyword' | 'semantic' | 'hybrid'
type Match = {
  kind: SearchKind
  key: string
  title: string
  detail: string
  meta: string
  /** Name hashed into an avatar colour (mail and people) or calendar colour (events). */
  hue: string
  /** An event's calendar colour, matching the calendar views. */
  hueValue?: number
  /** Event date tile: day and month. */
  day?: [string, string]
  target: SearchTarget
}

export const archiveSearchGroups: Record<SearchKind, { label: string; icon: string }> = {
  mail: { label: 'Mail', icon: 'i-lucide-mail' },
  contacts: { label: 'People', icon: 'i-lucide-contact-round' },
  calendar: { label: 'Events', icon: 'i-lucide-calendar-days' },
}

type ArchiveSearchOptions = {
  query: Ref<string>
  scope: Ref<'all' | SearchKind>
  mode: Ref<SearchMode>
  mailAccount: Ref<number>
  open: Ref<boolean>
  hasSeveralMailAccounts: Readonly<Ref<boolean>>
  accountName: (id?: number | null) => string
  hueOf: (event: { calendar: string; calendarId?: number }) => number | undefined
}

export function useArchiveSearch({
  query,
  scope,
  mode,
  mailAccount,
  open,
  hasSeveralMailAccounts,
  accountName,
  hueOf,
}: ArchiveSearchOptions) {
  const pending = ref(false)
  const error = ref('')
  const matches = ref<Match[]>([])
  const totals = ref<Partial<Record<SearchKind, number>>>({})
  const warnings = ref<string[]>([])
  const recent = ref<string[]>([])
  const upcoming = ref<Match[]>([])
  const searchesMail = computed(() => scope.value === 'all' || scope.value === 'mail')

  const recentKey = 'postroom.recent-searches'
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  let sequence = 0

  onMounted(() => {
    try {
      recent.value = JSON.parse(localStorage.getItem(recentKey) || '[]').slice(0, 5)
    } catch {
      recent.value = []
    }
  })
  function cancelSearch() {
    clearTimeout(timer)
    controller?.abort()
    ++sequence
    pending.value = false
  }
  onBeforeUnmount(cancelSearch)
  watch(open, shown => {
    if (!shown) {
      cancelSearch()
      return
    }
    if (query.value.trim()) void run()
    void loadUpcoming()
  })
  watch([query, scope, mode, mailAccount], () => {
    clearTimeout(timer)
    controller?.abort()
    ++sequence
    matches.value = []
    error.value = ''
    warnings.value = []
    totals.value = {}
    if (!open.value || !query.value.trim()) {
      pending.value = false
      return
    }
    pending.value = true
    timer = setTimeout(() => void run(), mode.value === 'keyword' ? 220 : 450)
  })

  function mailMatch(row: MailSummary, now: number): Match {
    const sender = mailSender(row.sender)
    // Across several accounts, each result names the one it is in.
    const account = hasSeveralMailAccounts.value && !mailAccount.value ? accountName(row.mailAccountId) : ''
    return {
      kind: 'mail',
      key: `mail-${row.id}`,
      title: row.subject || '(No subject)',
      detail: account ? `${sender.name} · ${account}` : sender.name,
      meta: row.date ? mailListDate(row.date, now) : row.folder,
      hue: sender.email || sender.name,
      target: { view: 'mail', id: row.id, folder: row.folder, mailAccountId: row.mailAccountId ?? undefined },
    }
  }
  async function run() {
    clearTimeout(timer)
    if (!query.value.trim()) return
    controller?.abort()
    controller = new AbortController()
    const current = ++sequence
    const signal = controller.signal
    const text = query.value.trim()
    pending.value = true
    error.value = ''
    const tasks: { kind: SearchKind; request: Promise<SearchPage> }[] = []
    if (searchesMail.value) {
      tasks.push({
        kind: 'mail',
        request: $fetch('/api/mail', {
          query: { query: text, mode: mode.value, mailAccountId: mailAccount.value || undefined, limit: 6 },
          signal,
        }),
      })
    }
    if (scope.value === 'all' || scope.value === 'contacts') {
      tasks.push({
        kind: 'contacts',
        request: $fetch('/api/contacts', { query: { query: text, limit: 5 }, signal }),
      })
    }
    if (scope.value === 'all' || scope.value === 'calendar') {
      tasks.push({
        kind: 'calendar',
        request: $fetch('/api/calendar', {
          query: {
            query: text,
            start: new Date(Date.now() - 182 * 86400_000).toISOString(),
            end: new Date(Date.now() + 182 * 86400_000).toISOString(),
            limit: 5,
          },
          signal,
        }),
      })
    }
    const responses = await Promise.allSettled(tasks.map(task => task.request))
    if (current !== sequence) return
    const rows: Match[] = []
    const notes: string[] = []
    const counts: Partial<Record<SearchKind, number>> = {}
    const now = Date.now()
    responses.forEach((response, index) => {
      const kind = tasks[index]!.kind
      if (response.status === 'rejected') {
        notes.push(`${archiveSearchGroups[kind].label} search is unavailable right now.`)
        return
      }
      const data = response.value
      counts[kind] = data.total
      if ('warnings' in data) notes.push(...data.warnings)
      if ('messages' in data) rows.push(...data.messages.map(row => mailMatch(row, now)))
      if ('contacts' in data) {
        for (const row of data.contacts) {
          const name = row.name || row.organization || row.emails[0] || 'Unnamed contact'
          rows.push({
            kind,
            key: `contact-${row.id}`,
            title: name,
            detail: [row.organization && row.name ? row.organization : '', ...row.emails, ...row.phones]
              .filter(Boolean)
              .join(' · '),
            meta: row.addressBook,
            hue: name,
            target: { view: 'contacts', id: row.id },
          })
        }
      }
      if ('events' in data) {
        for (const row of data.events) {
          const start = eventMoment(row.start)
          rows.push({
            kind,
            key: `event-${row.id}`,
            title: row.summary || 'Untitled event',
            detail: [row.allDay ? 'All day' : start.clock, row.location || row.calendar]
              .filter(Boolean)
              .join(' · '),
            meta: row.calendar,
            hue: row.calendar,
            hueValue: hueOf(row),
            day: shortDay(start.day).split(' ') as [string, string],
            target: { view: 'calendar', id: row.id, date: row.start },
          })
        }
      }
    })
    matches.value = rows
    totals.value = counts
    warnings.value = notes
    pending.value = false
    if (responses.every(response => response.status === 'rejected')) {
      error.value = 'Search is temporarily unavailable. Try again.'
    }
  }

  function remember() {
    const text = query.value.trim()
    if (!text) return
    recent.value = [text, ...recent.value.filter(item => item.toLowerCase() !== text.toLowerCase())].slice(
      0,
      5,
    )
    try {
      localStorage.setItem(recentKey, JSON.stringify(recent.value))
    } catch {
      // Private windows may refuse storage; recent searches are a convenience only.
    }
  }
  function forgetRecent() {
    recent.value = []
    try {
      localStorage.removeItem(recentKey)
    } catch {
      // See remember().
    }
  }
  async function loadUpcoming() {
    try {
      const data = await $fetch('/api/calendar', {
        query: {
          start: new Date().toISOString(),
          end: new Date(Date.now() + 14 * 86400_000).toISOString(),
          limit: 4,
        },
      })
      upcoming.value = data.events.map(row => {
        const start = eventMoment(row.start)
        return {
          kind: 'calendar',
          key: `upcoming-${row.id}`,
          title: row.summary || 'Untitled event',
          detail: row.allDay ? 'All day' : start.clock,
          meta: row.calendar,
          hue: row.calendar,
          hueValue: hueOf(row),
          day: shortDay(start.day).split(' ') as [string, string],
          target: { view: 'calendar', id: row.id, date: row.start },
        } satisfies Match
      })
    } catch {
      upcoming.value = []
    }
  }

  return {
    matches,
    totals,
    warnings,
    pending,
    error,
    upcoming,
    recent,
    remember,
    forgetRecent,
    searchesMail,
    run,
  }
}
