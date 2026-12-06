<script setup lang="ts">
import { tablistKeys } from '~/utils/tablist'
import PersonAvatar from './PersonAvatar.vue'
import { ref, watch, onMounted, onBeforeUnmount, nextTick, useTemplateRef, computed, useId } from 'vue'
import type { SearchTarget } from '~/types/search'
import { calendarHue, eventMoment, shortDay, todayKey } from '~/utils/calendar'
import { mailListDate, mailSender } from '~/utils/mail-presentation'
import { useModifierKey } from '~/composables/useModifierKey'
import type { MailSummary } from '../../shared/mail'
import type { MailSearchResult } from '~/types/api'
import type { calendarEvents, listContacts } from '../../server/lib/dav'
type SearchPage =
  MailSearchResult | Awaited<ReturnType<typeof calendarEvents>> | Awaited<ReturnType<typeof listContacts>>

type Kind = 'mail' | 'contacts' | 'calendar'
type Mode = 'keyword' | 'semantic' | 'hybrid'
type Match = {
  kind: Kind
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

const props = defineProps<{
  view: string
  /** Event colours matching the calendar views; search falls back to name-based hues without it. */
  hueOf?: (event: { calendar: string; calendarId?: number }) => number
  /** With several, mail search can narrow to one and results name their account. */
  mailAccounts?: { id: number; label: string; email: string }[]
}>()
const hueOf = (event: { calendar: string; calendarId?: number }) => props.hueOf?.(event)
const emit = defineEmits<{ navigate: [target: SearchTarget]; help: [] }>()
const open = ref(false)
const query = ref('')
const scope = ref<'all' | Kind>('all')
const scopeId = useId()
// Hybrid combines exact words with meaning, so it is the most forgiving default.
const mode = ref<Mode>('hybrid')
/** One mail account's id, or 0 for all of them. */
const mailAccount = ref(0)
const accountName = (id?: number | null) => {
  const account = props.mailAccounts?.find(item => item.id === id)
  return account ? account.label || account.email : ''
}
const accountItems = computed(() => [
  { label: 'All accounts', value: 0 },
  ...(props.mailAccounts || []).map(account => ({ label: accountName(account.id), value: account.id })),
])
const pending = ref(false)
const error = ref('')
const active = ref(-1)
// Highlighted Quick actions tile while the query is empty.
const tile = ref(0)
const tileColumns = 4
const matches = ref<Match[]>([])
const totals = ref<Partial<Record<Kind, number>>>({})
const warnings = ref<string[]>([])
const recent = ref<string[]>([])
const input = useTemplateRef<HTMLInputElement>('searchInput')
const mod = useModifierKey()

const scopes = [
  { label: 'All', value: 'all', icon: 'i-lucide-layers' },
  { label: 'Mail', value: 'mail', icon: 'i-lucide-mail' },
  { label: 'Contacts', value: 'contacts', icon: 'i-lucide-contact-round' },
  { label: 'Calendar', value: 'calendar', icon: 'i-lucide-calendar-days' },
] as const
const modes = [
  { value: 'keyword', label: 'Keyword', icon: 'i-lucide-text-search', hint: 'Exact words' },
  { value: 'semantic', label: 'Semantic', icon: 'i-lucide-sparkles', hint: 'By meaning' },
  { value: 'hybrid', label: 'Hybrid', icon: 'i-lucide-blend', hint: 'Both combined' },
] as const
const groups: Record<Kind, { label: string; icon: string }> = {
  mail: { label: 'Mail', icon: 'i-lucide-mail' },
  contacts: { label: 'People', icon: 'i-lucide-contact-round' },
  calendar: { label: 'Events', icon: 'i-lucide-calendar-days' },
}
const quickActions = [
  { label: 'Inbox', icon: 'i-lucide-inbox', to: '/mail/inbox' },
  { label: 'All mail', icon: 'i-lucide-mails', to: '/mail/all' },
  { label: 'Needs review', icon: 'i-lucide-sparkles', to: '/mail/review' },
  { label: 'Today', icon: 'i-lucide-calendar-check', to: `/calendar?start=${todayKey()}` },
  { label: 'Contacts', icon: 'i-lucide-contact-round', to: '/contacts' },
  { label: 'Activity', icon: 'i-lucide-activity', to: '/activity' },
  { label: 'Appearance', icon: 'i-lucide-palette', to: '/settings/profile' },
  { label: 'Connect MCP', icon: 'i-lucide-plug', to: '/connect' },
]
/** The next few events, shown before typing. */
const upcoming = ref<Match[]>([])
const searchesMail = computed(() => scope.value === 'all' || scope.value === 'mail')
const terms = computed(() =>
  query.value
    .trim()
    .split(/\s+/)
    .filter(term => term.length > 1)
    .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
)
const recentKey = 'postroom.recent-searches'
let timer: ReturnType<typeof setTimeout> | undefined
let controller: AbortController | undefined
let sequence = 0

function shortcut(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    open.value = !open.value
  }
}
onMounted(() => {
  window.addEventListener('keydown', shortcut)
  try {
    recent.value = JSON.parse(localStorage.getItem(recentKey) || '[]').slice(0, 5)
  } catch {
    recent.value = []
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', shortcut)
  clearTimeout(timer)
  controller?.abort()
})
watch(open, async value => {
  if (value) {
    tile.value = 0
    await nextTick()
    input.value?.focus()
    input.value?.select()
    if (query.value.trim()) void run()
    void loadUpcoming()
  } else {
    clearTimeout(timer)
    controller?.abort()
    ++sequence
    pending.value = false
  }
})
watch([query, scope, mode, mailAccount], () => {
  clearTimeout(timer)
  controller?.abort()
  ++sequence
  matches.value = []
  error.value = ''
  warnings.value = []
  totals.value = {}
  active.value = -1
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
  const account = accountItems.value.length > 2 && !mailAccount.value ? accountName(row.mailAccountId) : ''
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
  const tasks: { kind: Kind; request: Promise<SearchPage> }[] = []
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
  const counts: Partial<Record<Kind, number>> = {}
  const now = Date.now()
  responses.forEach((response, index) => {
    const kind = tasks[index]!.kind
    if (response.status === 'rejected') {
      notes.push(`${groups[kind].label} search is unavailable right now.`)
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
  active.value = rows.length ? 0 : -1
  pending.value = false
  if (responses.every(response => response.status === 'rejected')) {
    error.value = 'Search is temporarily unavailable. Try again.'
  }
}

function remember() {
  const text = query.value.trim()
  if (!text) return
  recent.value = [text, ...recent.value.filter(item => item.toLowerCase() !== text.toLowerCase())].slice(0, 5)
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
function visit(path: string) {
  open.value = false
  void navigateTo(path)
}
function showHelp() {
  open.value = false
  emit('help')
}
defineExpose({ show: () => (open.value = true) })
function go(target: SearchTarget) {
  open.value = false
  emit('navigate', target)
}
function choose(index: number) {
  const match = matches.value[index]
  if (!match) return
  remember()
  go(match.target)
}
function moveTile(delta: number) {
  const last = quickActions.length - 1
  tile.value = Math.min(last, Math.max(0, tile.value + delta))
  document.getElementById(`quick-action-${tile.value}`)?.scrollIntoView({ block: 'nearest' })
}
function sideways(direction: number, event: KeyboardEvent) {
  // With a query, left and right belong to the text caret.
  if (query.value.trim()) return
  event.preventDefault()
  moveTile(direction)
}
function move(direction: number) {
  if (!query.value.trim()) return moveTile(direction * tileColumns)
  if (!matches.value.length) return
  active.value = (active.value + direction + matches.value.length) % matches.value.length
  document.getElementById(`archive-result-${active.value}`)?.scrollIntoView({ block: 'nearest' })
}
function cycleScope(direction: number) {
  const index = scopes.findIndex(item => item.value === scope.value)
  scope.value = scopes[(index + direction + scopes.length) % scopes.length]!.value
}
function enter() {
  if (!query.value.trim()) return visit(quickActions[tile.value]!.to)
  if (active.value >= 0) choose(active.value)
  else void run()
}
function allResults(kind: Kind) {
  remember()
  go({
    view: kind,
    query: query.value.trim(),
    mode: mode.value,
    mailAccountId: kind === 'mail' ? mailAccount.value || undefined : undefined,
  })
}
function isFirstOfGroup(index: number) {
  return index === 0 || matches.value[index - 1]!.kind !== matches.value[index]!.kind
}
/** Split text into plain and matching runs, so matches can be highlighted without v-html. */
function highlight(text: string) {
  if (!terms.value.length) return [{ text, hit: false }]
  // Splitting on a capture group puts the matches at odd indices.
  return text
    .split(new RegExp(`(${terms.value.join('|')})`, 'gi'))
    .map((part, index) => ({ text: part, hit: index % 2 === 1 }))
    .filter(part => part.text)
}
</script>

<template>
  <PostroomModal
    v-model:open="open"
    :close-on-outside="true"
    title="Search your archive"
    description="Search indexed mail, contacts and calendar events. Use the arrow keys to choose a result, Enter to open it, Tab to switch category and Escape to close."
    :ui="{ content: 'spotlight-panel' }"
  >
    <button
      class="nav-search"
      aria-label="Search mail, calendar and contacts"
      aria-keyshortcuts="Control+K Meta+K"
    >
      <UIcon name="i-lucide-search" /><span>Search your archive</span
      ><span class="search-shortcut"
        ><UKbd>{{ mod }}</UKbd
        ><UKbd>K</UKbd></span
      >
    </button>
    <template #content>
      <form class="spotlight-search" @submit.prevent="enter">
        <UIcon
          :name="pending ? 'i-lucide-loader-circle' : 'i-lucide-search'"
          :class="['spotlight-search-icon', { 'animate-spin': pending, typing: query.trim() }]"
        />
        <input
          ref="searchInput"
          v-model="query"
          class="spotlight-input"
          autocomplete="off"
          spellcheck="false"
          :maxlength="1000"
          :placeholder="
            scope === 'all'
              ? 'Search mail, people and events…'
              : scope === 'mail'
                ? 'Search mail…'
                : scope === 'contacts'
                  ? 'Search people…'
                  : 'Search events…'
          "
          aria-label="Search your archive"
          role="combobox"
          aria-controls="archive-search-results"
          aria-expanded="true"
          :aria-activedescendant="active >= 0 ? `archive-result-${active}` : undefined"
          @keydown.down.prevent="move(1)"
          @keydown.up.prevent="move(-1)"
          @keydown.left="sideways(-1, $event)"
          @keydown.right="sideways(1, $event)"
          @keydown.tab.exact.prevent="cycleScope(1)"
          @keydown.shift.tab.prevent="cycleScope(-1)"
        />
        <button
          v-if="query"
          type="button"
          class="spotlight-clear"
          aria-label="Clear search"
          @click="query = ''"
        >
          <UIcon name="i-lucide-x" />
        </button>
        <button type="button" class="spotlight-escape" aria-label="Close search" @click="open = false">
          <UKbd>Esc</UKbd>
        </button>
      </form>

      <div class="spotlight-filters">
        <div class="spotlight-scopes" role="tablist" aria-label="Search category" @keydown="tablistKeys">
          <button
            v-for="item in scopes"
            :id="`${scopeId}-${item.value}`"
            :key="item.value"
            type="button"
            role="tab"
            :class="{ active: scope === item.value }"
            :tabindex="scope === item.value ? 0 : -1"
            :aria-selected="scope === item.value"
            :aria-controls="`${scopeId}-panel`"
            @click="scope = item.value"
          >
            <UIcon :name="item.icon" />{{ item.label }}
            <span v-if="item.value !== 'all' && totals[item.value] !== undefined" class="spotlight-count">{{
              totals[item.value]!.toLocaleString('en-GB')
            }}</span>
          </button>
        </div>
        <div v-if="searchesMail" class="spotlight-mail-filters">
          <USelect
            v-if="accountItems.length > 2"
            v-model="mailAccount"
            :items="accountItems"
            size="sm"
            variant="soft"
            icon="i-lucide-at-sign"
            aria-label="Mail account"
            class="spotlight-account"
          />
          <div class="spotlight-modes" role="group" aria-label="Mail search mode">
            <button
              v-for="item in modes"
              :key="item.value"
              type="button"
              :class="{ active: mode === item.value }"
              :aria-pressed="mode === item.value"
              :title="`${item.label}: ${item.hint}`"
              @click="mode = item.value"
            >
              <UIcon :name="item.icon" /><span class="spotlight-mode-label">{{ item.label }}</span>
            </button>
          </div>
        </div>
      </div>

      <div
        :id="`${scopeId}-panel`"
        role="tabpanel"
        :aria-labelledby="`${scopeId}-${scope}`"
        class="spotlight-results"
      >
        <div id="archive-search-results" role="listbox" aria-label="Search results" :aria-busy="pending">
          <div v-if="!query.trim()" class="spotlight-start">
            <section aria-labelledby="spotlight-actions">
              <h3 id="spotlight-actions" class="spotlight-heading">Quick actions</h3>
              <div class="spotlight-actions">
                <button
                  v-for="(item, index) in quickActions"
                  :id="`quick-action-${index}`"
                  :key="item.to"
                  type="button"
                  :class="{ active: index === tile }"
                  @pointermove="tile = index"
                  @click="visit(item.to)"
                >
                  <UIcon :name="item.icon" />
                  <span>{{ item.label }}</span>
                </button>
              </div>
            </section>
            <div class="spotlight-columns">
              <section aria-labelledby="spotlight-recent">
                <h3 id="spotlight-recent" class="spotlight-heading">
                  Recent searches
                  <button
                    v-if="recent.length"
                    type="button"
                    class="spotlight-group-action"
                    @click="forgetRecent"
                  >
                    Clear
                  </button>
                </h3>
                <button
                  v-for="item in recent"
                  :key="item"
                  type="button"
                  class="spotlight-recent"
                  @click="query = item"
                >
                  <UIcon name="i-lucide-history" /><span class="spotlight-recent-text">{{ item }}</span>
                </button>
                <p v-if="!recent.length" class="spotlight-quiet">Searches you open appear here.</p>
              </section>
              <section aria-labelledby="spotlight-upcoming">
                <h3 id="spotlight-upcoming" class="spotlight-heading">Coming up</h3>
                <button
                  v-for="item in upcoming"
                  :key="item.key"
                  type="button"
                  class="spotlight-upcoming"
                  @click="go(item.target)"
                >
                  <span class="spotlight-date" :style="{ '--cal-h': item.hueValue ?? calendarHue(item.hue) }">
                    <strong>{{ item.day![0] }}</strong><small>{{ item.day![1] }}</small>
                  </span>
                  <span class="spotlight-recent-text">{{ item.title }}</span>
                  <small>{{ item.detail }}</small>
                </button>
                <p v-if="!upcoming.length" class="spotlight-quiet">Nothing in the next two weeks.</p>
              </section>
            </div>
          </div>

          <div v-else-if="pending && !matches.length" class="spotlight-loading">
            <USkeleton v-for="n in 4" :key="n" class="h-11 w-full" />
            <span class="sr-only" role="status">Searching your archive</span>
          </div>

          <template v-else-if="matches.length">
            <template v-for="(match, index) in matches" :key="match.key">
              <p v-if="isFirstOfGroup(index)" class="spotlight-group">
                <UIcon :name="groups[match.kind].icon" />{{ groups[match.kind].label }}
                <span class="spotlight-count">{{ totals[match.kind]?.toLocaleString('en-GB') }}</span>
                <button type="button" class="spotlight-group-action" @click="allResults(match.kind)">
                  View all <UIcon name="i-lucide-arrow-right" />
                </button>
              </p>
              <button
                :id="`archive-result-${index}`"
                type="button"
                :class="['spotlight-result', { active: index === active }]"
                role="option"
                :aria-selected="index === active"
                @pointermove="active = index"
                @click="choose(index)"
              >
                <span
                  v-if="match.day"
                  class="spotlight-date"
                  :style="{ '--cal-h': match.hueValue ?? calendarHue(match.hue) }"
                >
                  <strong>{{ match.day[0] }}</strong><small>{{ match.day[1] }}</small>
                </span>
                <PersonAvatar
                  v-else
                  class="spotlight-avatar"
                  :name="match.kind === 'mail' ? match.detail : match.title"
                  :hue-key="match.hue"
                />
                <span class="spotlight-result-copy">
                  <strong
                    ><template v-for="(part, partIndex) in highlight(match.title)" :key="partIndex"
                      ><mark v-if="part.hit">{{ part.text }}</mark
                      ><template v-else>{{ part.text }}</template></template
                    ></strong
                  >
                  <span
                    ><template v-for="(part, partIndex) in highlight(match.detail)" :key="partIndex"
                      ><mark v-if="part.hit">{{ part.text }}</mark
                      ><template v-else>{{ part.text }}</template></template
                    ></span
                  >
                </span>
                <small class="spotlight-meta">{{ match.meta }}</small>
                <UKbd v-if="index === active" class="spotlight-enter">↵</UKbd>
              </button>
            </template>
          </template>

          <div v-else-if="error" class="spotlight-empty" role="alert">
            <UIcon name="i-lucide-circle-alert" />
            <p>{{ error }}</p>
            <UButton variant="soft" @click="run">Try again</UButton>
          </div>

          <div v-else class="spotlight-empty">
            <UIcon name="i-lucide-search-x" />
            <p>No matches for “{{ query.trim() }}”</p>
            <span v-if="searchesMail && mode === 'keyword'">
              Keyword search needs the exact words.
              <button type="button" class="spotlight-inline-action" @click="mode = 'semantic'">
                Search by meaning instead
              </button>
            </span>
            <span v-else>Try fewer words or another category.</span>
          </div>
        </div>
      </div>
      <div v-if="warnings.length" class="spotlight-warnings" role="status">
        <p v-for="warning in warnings" :key="warning">
          <UIcon name="i-lucide-triangle-alert" />{{ warning }}
        </p>
      </div>
      <div class="spotlight-footer">
        <span><UKbd>↑</UKbd><UKbd>↓</UKbd> navigate</span>
        <span><UKbd>↵</UKbd> open</span>
        <span><UKbd>Tab</UKbd> category</span>
        <span class="spotlight-footer-context">
          {{
            searchesMail && mailAccount
              ? accountName(mailAccount)
              : props.view === 'mail' && searchesMail
                ? 'All mail folders'
                : 'Your whole archive'
          }}
          · {{ searchesMail ? modes.find(item => item.value === mode)!.label : 'Keyword' }}
        </span>
        <button type="button" class="spotlight-help" @click="showHelp"><UKbd>?</UKbd> shortcuts</button>
      </div>
    </template>
  </PostroomModal>
</template>

<style>
.spotlight-panel {
  top: min(14vh, 130px);
  width: min(720px, calc(100vw - 32px));
  max-width: none;
  max-height: min(76dvh, 700px);
  overflow: hidden;
  background: var(--card-solid);
  border: 1px solid var(--line);
  border-radius: calc(var(--radius-card) + 4px);
  box-shadow:
    0 30px 80px -20px rgb(0 0 0 / 55%),
    0 0 0 1px rgb(255 255 255 / 3%) inset,
    0 0 70px -24px var(--glow);
  translate: -50% 0;
}

/* Query */
.spotlight-search {
  display: flex;
  flex-shrink: 0;
  gap: 10px;
  align-items: center;
  padding: 16px 18px 14px;
}

.spotlight-search-icon {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  color: var(--muted);
  transition: color 0.15s ease-out;
}

.spotlight-search-icon.typing {
  color: var(--accent);
}

.spotlight-input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 18px;
  color: var(--ui-text-highlighted);
  outline: none;
  background: transparent;
  border: 0;
}

/* The panel itself frames the query; no focus ring inside it. */
.spotlight-input:focus-visible {
  outline: none;
}

.spotlight-input::placeholder {
  color: var(--muted);
  opacity: 0.8;
}

.spotlight-clear,
.spotlight-escape {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  color: var(--muted);
  cursor: pointer;
}

.spotlight-clear {
  padding: 4px;
  border-radius: 999px;
}

.spotlight-clear:hover {
  color: var(--ui-text-highlighted);
  background: var(--hover);
}

/* Category and mode */
.spotlight-filters {
  display: flex;
  flex-shrink: 0;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  padding: 4px 16px 14px;
  border-bottom: 1px solid var(--line);
}

.spotlight-scopes,
.spotlight-modes {
  display: flex;
  gap: 4px;
}

.spotlight-mail-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.spotlight-account {
  max-width: 200px;
  border-radius: 999px;
}

.spotlight-scopes button,
.spotlight-modes button {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
  cursor: pointer;
  border-radius: 999px;
  transition:
    background 0.15s ease-out,
    color 0.15s ease-out;
}

.spotlight-scopes button:hover,
.spotlight-modes button:hover {
  color: var(--ui-text-highlighted);
  background: var(--hover);
}

.spotlight-scopes button.active {
  color: var(--accent);
  background: var(--selected);
  box-shadow: inset 0 0 0 1px var(--selected-ring);
}

.spotlight-modes {
  padding: 2px;
  background: var(--subtle);
  border-radius: 999px;
}

.spotlight-modes button {
  padding: 3px 9px;
}

.spotlight-modes button.active {
  color: var(--ui-text-highlighted);
  background: var(--card-solid);
  box-shadow: 0 1px 2px rgb(0 0 0 / 12%);
}

.spotlight-scopes .iconify,
.spotlight-modes .iconify {
  width: 13px;
  height: 13px;
}

.spotlight-count {
  padding: 0 6px;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  background: var(--subtle);
  border-radius: 999px;
}

/* Results */
.spotlight-results {
  min-height: 180px;
  padding: 6px 8px 10px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.spotlight-group {
  position: sticky;
  top: -6px;
  z-index: 1;
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 12px 10px 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  background: var(--card-solid);
}

.spotlight-group .iconify {
  width: 13px;
  height: 13px;
}

.spotlight-group-action {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  margin-left: auto;
  font-size: 11px;
  font-weight: 500;
  color: var(--accent);
  text-transform: none;
  letter-spacing: 0;
  cursor: pointer;
}

.spotlight-group-action:hover {
  text-decoration: underline;
}

.spotlight-result {
  position: relative;
  display: flex;
  gap: 12px;
  align-items: center;
  width: 100%;
  padding: 8px 10px;
  text-align: left;
  cursor: pointer;
  border-radius: var(--radius-row);
}

.spotlight-result.active {
  background: var(--selected);
  box-shadow: inset 0 0 0 1px var(--selected-ring);
}

.spotlight-avatar {
  width: 34px;
  height: 34px;
  font-size: 12px;
}

.spotlight-date {
  display: grid;
  flex-shrink: 0;
  place-content: center;
  width: 34px;
  height: 34px;
  line-height: 1;
  color: oklch(70% 0.14 var(--cal-h));
  text-align: center;
  background: oklch(68% 0.15 var(--cal-h) / 18%);
  border-radius: 9px;
}

.spotlight-date strong {
  font-size: 14px;
  font-weight: 700;
}

.spotlight-date small {
  font-size: 9px;
  font-weight: 600;
  text-transform: uppercase;
}

.spotlight-result-copy {
  display: grid;
  flex: 1;
  gap: 2px;
  min-width: 0;
}

.spotlight-result-copy > * {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spotlight-result-copy strong {
  font-size: 14px;
  font-weight: 550;
  color: var(--ui-text-highlighted);
}

.spotlight-result-copy span {
  font-size: 12px;
  color: var(--muted);
}

.spotlight-result mark {
  color: inherit;
  background: color-mix(in oklab, var(--accent) 22%, transparent);
  border-radius: 3px;
}

.spotlight-meta {
  flex-shrink: 0;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  white-space: nowrap;
}

.spotlight-enter {
  flex-shrink: 0;
}

/* Before typing */
.spotlight-recent {
  display: flex;
  gap: 10px;
  align-items: center;
  width: 100%;
  padding: 8px 10px;
  font-size: 13px;
  color: var(--ui-text);
  text-align: left;
  cursor: pointer;
  border-radius: var(--radius-row);
}

.spotlight-recent:hover {
  background: var(--hover);
}

.spotlight-recent-text {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spotlight-recent .iconify {
  flex-shrink: 0;
  color: var(--muted);
}

/* Before typing: quick actions, then recent searches beside upcoming events. */
.spotlight-start {
  display: grid;
  gap: 18px;
  padding: 10px 8px 6px;
}

.spotlight-heading {
  display: flex;
  gap: 8px;
  align-items: center;
  padding-bottom: 8px;
  margin: 0 8px 8px;
  font-size: 11px;
  font-weight: 700;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  border-bottom: 1px solid var(--line);
}

.spotlight-actions {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
}

.spotlight-actions button {
  display: grid;
  gap: 8px;
  justify-items: center;
  padding: 14px 6px 12px;
  font-size: 13px;
  color: var(--ui-text);
  cursor: pointer;
  border-radius: var(--radius-row);
  transition:
    background 0.15s ease-out,
    color 0.15s ease-out;
}

.spotlight-actions button:hover,
.spotlight-actions button.active,
.spotlight-actions button:focus-visible {
  color: var(--ui-text-highlighted);
  background: var(--hover);
}

.spotlight-actions .iconify {
  width: 22px;
  height: 22px;
  color: var(--accent);
  transition: transform 0.15s ease-out;
}

.spotlight-actions button:hover .iconify,
.spotlight-actions button.active .iconify {
  transform: translateY(-1px) scale(1.06);
}

.spotlight-columns {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.spotlight-upcoming {
  display: flex;
  gap: 10px;
  align-items: center;
  width: 100%;
  padding: 6px 10px;
  font-size: 13px;
  color: var(--ui-text-highlighted);
  text-align: left;
  cursor: pointer;
  border-radius: var(--radius-row);
}

.spotlight-upcoming:hover {
  background: var(--hover);
}

.spotlight-upcoming small {
  flex-shrink: 0;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.spotlight-quiet {
  padding: 6px 10px;
  font-size: 12px;
  color: var(--muted);
}

/* States */
.spotlight-loading {
  display: grid;
  gap: 8px;
  padding: 12px 10px;
}

.spotlight-empty {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  justify-content: center;
  min-height: 190px;
  padding: 24px;
  text-align: center;
}

.spotlight-empty > .iconify {
  box-sizing: content-box;
  width: 22px;
  height: 22px;
  padding: 12px;
  color: var(--muted);
  background: var(--subtle);
  border-radius: 50%;
}

.spotlight-empty p {
  font-size: 14px;
  font-weight: 550;
  color: var(--ui-text-highlighted);
}

.spotlight-empty > span {
  font-size: 12px;
  color: var(--muted);
}

.spotlight-inline-action {
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
}

.spotlight-inline-action:hover {
  text-decoration: underline;
}

.spotlight-warnings {
  display: grid;
  gap: 4px;
  padding: 8px 18px;
  font-size: 11px;
  color: var(--muted);
  border-top: 1px solid var(--line);
}

.spotlight-warnings p {
  display: flex;
  gap: 6px;
  align-items: center;
}

.spotlight-footer {
  display: flex;
  flex-shrink: 0;
  gap: 14px;
  align-items: center;
  padding: 10px 18px;
  font-size: 11px;
  color: var(--muted);
  background: color-mix(in oklab, var(--subtle) 50%, transparent);
  border-top: 1px solid var(--line);
}

.spotlight-help {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  color: inherit;
  cursor: pointer;
}

.spotlight-help:hover {
  color: var(--ui-text-highlighted);
}

.spotlight-footer > span {
  display: inline-flex;
  gap: 4px;
  align-items: center;
}

.spotlight-footer-context {
  margin-left: auto;
}

@media (width <= 760px) {
  .spotlight-panel {
    top: max(8px, env(safe-area-inset-top));
    width: calc(100vw - 16px);
    max-height: calc(100dvh - 16px);
    border-radius: var(--radius-card);
  }

  .spotlight-search {
    padding: 12px 14px;
  }

  .spotlight-input {
    font-size: 16px;
  }

  /* Categories scroll on their own row; the search mode gets the row below. */
  .spotlight-filters {
    padding: 2px 10px 12px;
  }

  .spotlight-scopes {
    width: 100%;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .spotlight-scopes button,
  .spotlight-modes button {
    flex-shrink: 0;
  }

  .spotlight-meta,
  .spotlight-enter,
  .spotlight-footer {
    display: none;
  }

  .spotlight-actions button {
    padding: 12px 2px 10px;
    font-size: 11px;
  }

  .spotlight-columns {
    grid-template-columns: 1fr;
  }

  .spotlight-result {
    padding-block: 10px;
  }
}
</style>
