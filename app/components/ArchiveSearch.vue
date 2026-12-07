<script setup lang="ts">
import { tablistKeys } from '~/utils/tablist'
import PersonAvatar from './PersonAvatar.vue'
import { ref, watch, onMounted, onBeforeUnmount, nextTick, useTemplateRef, computed, useId } from 'vue'
import type { SearchTarget } from '~/types/search'
import { calendarHue, todayKey } from '~/utils/calendar'
import { useModifierKey } from '~/composables/useModifierKey'
import {
  archiveSearchGroups as groups,
  useArchiveSearch,
  type SearchKind,
  type SearchMode,
} from '~/composables/useArchiveSearch'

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
const scope = ref<'all' | SearchKind>('all')
const scopeId = useId()
// Hybrid combines exact words with meaning, so it is the most forgiving default.
const mode = ref<SearchMode>('hybrid')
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
const active = ref(-1)
// Highlighted Quick actions tile while the query is empty.
const tile = ref(0)
const tileColumns = 4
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
const quickActions = [
  { label: 'Inbox', icon: 'i-lucide-inbox', to: '/mail/inbox' },
  { label: 'All mail', icon: 'i-lucide-mails', to: '/mail/all' },
  { label: 'Needs review', icon: 'i-lucide-sparkles', to: '/mail/review' },
  { label: 'Today', icon: 'i-lucide-calendar-check', to: `/calendar?start=${todayKey()}` },
  { label: 'Contacts', icon: 'i-lucide-contact-round', to: '/contacts' },
  { label: 'Activity', icon: 'i-lucide-activity', to: '/activity' },
  { label: 'Appearance', icon: 'i-lucide-palette', to: '/settings/appearance' },
  { label: 'Connect MCP', icon: 'i-lucide-plug', to: '/connect' },
]
const {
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
} = useArchiveSearch({
  query,
  scope,
  mode,
  mailAccount,
  open,
  hasSeveralMailAccounts: computed(() => accountItems.value.length > 2),
  accountName,
  hueOf,
})
watch(matches, rows => (active.value = rows.length ? 0 : -1))
const terms = computed(() =>
  query.value
    .trim()
    .split(/\s+/)
    .filter(term => term.length > 1)
    .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
)
function shortcut(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    open.value = !open.value
  }
}
onMounted(() => window.addEventListener('keydown', shortcut))
onBeforeUnmount(() => window.removeEventListener('keydown', shortcut))
watch(open, async value => {
  if (!value) return
  tile.value = 0
  await nextTick()
  input.value?.focus()
  input.value?.select()
})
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
function allResults(kind: SearchKind) {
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
        <button type="button" class="spotlight-back" aria-label="Close search" @click="open = false">
          <UIcon name="i-lucide-arrow-left" />
        </button>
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
            <RowSkeleton :rows="4" lead="tile" :lines="2" />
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
            <UIcon mode="svg" name="i-lucide-circle-alert" />
            <p>{{ error }}</p>
            <UButton variant="soft" @click="run">Try again</UButton>
          </div>

          <div v-else class="spotlight-empty">
            <UIcon mode="svg" name="i-lucide-search-x" />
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
  translate: -50% 0;
}

/* Query */
.spotlight-search {
  display: flex;
  flex-shrink: 0;
  gap: 10px;
  align-items: center;

  /* The search row is this dialog's header: the shared height and side spacing. */
  min-height: 60px;
  padding: 10px 24px;
}

.spotlight-search-icon {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  color: var(--muted);
  transition: color var(--duration-fast) var(--ease-out);
}

.spotlight-search-icon.typing {
  color: var(--accent);
}

.spotlight-input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: var(--text-title);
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
  padding: 4px 24px 14px;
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
  font-size: var(--text-meta);
  font-weight: 500;
  color: var(--muted);
  cursor: pointer;
  border-radius: 999px;
  transition:
    background var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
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
  padding: 4px 8px;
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
  font-size: var(--text-tiny);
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
  font-size: var(--text-label);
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
  font-size: var(--text-label);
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
  font-size: var(--text-meta);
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
  font-size: var(--text-body);
  font-weight: 700;
}

.spotlight-date small {
  font-size: var(--text-tiny);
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
  font-size: var(--text-body);
  font-weight: 550;
  color: var(--ui-text-highlighted);
}

.spotlight-result-copy span {
  font-size: var(--text-meta);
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
  font-size: var(--text-label);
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
  font-size: var(--text-small);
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
  font-size: var(--text-label);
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
  font-size: var(--text-small);
  color: var(--ui-text);
  cursor: pointer;
  border-radius: var(--radius-row);
  transition:
    background var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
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
  transition: transform var(--duration-fast) var(--ease-out);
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
  font-size: var(--text-small);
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
  font-size: var(--text-label);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.spotlight-quiet {
  padding: 6px 10px;
  font-size: var(--text-meta);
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
  font-size: var(--text-body);
  font-weight: 550;
  color: var(--ui-text-highlighted);
}

.spotlight-empty > span {
  font-size: var(--text-meta);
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
  font-size: var(--text-label);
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
  font-size: var(--text-label);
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
    font-size: var(--text-heading);
  }

  /* Categories scroll on their own row; the search mode gets the row below. */
  .spotlight-filters {
    padding: 2px 10px 12px;
  }

  /* A fade marks each side that has more categories to scroll to. */
  .spotlight-scopes {
    width: 100%;
    overflow-x: auto;
    scrollbar-width: none;
    mask-image: linear-gradient(
      to right,
      transparent,
      #000 var(--scopes-fade-start),
      #000 calc(100% - var(--scopes-fade-end)),
      transparent
    );
    animation: spotlight-scopes-fade linear both;
    animation-timeline: scroll(self inline);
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
    font-size: var(--text-label);
  }

  .spotlight-columns {
    grid-template-columns: 1fr;
  }

  .spotlight-result {
    padding-block: 10px;
  }
}

.spotlight-back {
  display: none;
}

/* A phone shows search as its own page: full screen, a back arrow, one row of filters. */
@media (width < 700px) {
  .spotlight-panel {
    inset: 0;
    display: flex;
    flex-direction: column;
    width: 100vw;
    height: 100dvh;
    max-height: none;
    padding-top: env(safe-area-inset-top, 0);
    padding-bottom: env(safe-area-inset-bottom, 0);
    border: 0;
    border-radius: 0;
    box-shadow: none;
    translate: none;
  }

  .spotlight-panel[data-state='open'] {
    animation: spotlight-page-in var(--duration-base) var(--ease-out);
  }

  .spotlight-panel[data-state='closed'] {
    animation: spotlight-page-out var(--duration-fast) var(--ease-in);
  }

  .spotlight-search {
    gap: 4px;
    padding: 6px 12px 6px 4px;
  }

  .spotlight-back {
    display: grid;
    flex-shrink: 0;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--ui-text);
    border-radius: 12px;
  }

  .spotlight-back > span {
    width: 20px;
    height: 20px;
  }

  .spotlight-search-icon,
  .spotlight-escape {
    display: none;
  }

  .spotlight-filters {
    flex-wrap: nowrap;
    gap: 6px;
    padding: 0 12px 8px;
  }

  .spotlight-scopes {
    flex: 1;
    min-width: 0;
  }

  .spotlight-mail-filters {
    flex-shrink: 0;
  }

  .spotlight-mode-label {
    display: none;
  }

  .spotlight-results {
    flex: 1;
    min-height: 0;
    max-height: none;
    overflow-y: auto;
  }
}

@keyframes spotlight-page-in {
  from {
    opacity: 0;
    transform: translateY(24px);
  }
}

@keyframes spotlight-page-out {
  to {
    opacity: 0;
    transform: translateY(24px);
  }
}

/* Driven by the categories' own scroll position; without a scroll timeline neither edge fades. */
@property --scopes-fade-start {
  syntax: '<length>';
  inherits: false;
  initial-value: 0;
}

@property --scopes-fade-end {
  syntax: '<length>';
  inherits: false;
  initial-value: 0;
}

@keyframes spotlight-scopes-fade {
  0% {
    --scopes-fade-start: 0;
    --scopes-fade-end: 28px;
  }

  8% {
    --scopes-fade-start: 28px;
  }

  92% {
    --scopes-fade-end: 28px;
  }

  100% {
    --scopes-fade-start: 28px;
    --scopes-fade-end: 0;
  }
}
</style>
