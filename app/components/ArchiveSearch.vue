<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount, nextTick, useTemplateRef, computed } from 'vue'
import type { SearchTarget } from '~/types/search'

const props = defineProps<{ view: string }>()
const emit = defineEmits<{ navigate: [target: SearchTarget] }>()
const open = ref(false)
const query = ref('')
const scope = ref('all')
const mode = ref<'keyword' | 'semantic' | 'hybrid'>('keyword')
const pending = ref(false)
const error = ref('')
const active = ref(-1)
const matches = ref<any[]>([])
const totals = ref<Record<string, number>>({})
const warnings = ref<string[]>([])
const input = useTemplateRef('searchInput')
const mod = ref('Ctrl')
const scopes = [
  { label: 'All', value: 'all' },
  { label: 'Mail', value: 'mail' },
  { label: 'Contacts', value: 'contacts' },
  { label: 'Calendar', value: 'calendar' },
]
const viewAllKind = computed(
  () => (scope.value === 'all' ? 'mail' : scope.value) as 'mail' | 'calendar' | 'contacts',
)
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
  mod.value = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  window.addEventListener('keydown', shortcut)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', shortcut)
  clearTimeout(timer)
  controller?.abort()
})
watch(open, async value => {
  if (value) {
    await nextTick()
    input.value?.inputRef?.focus()
    if (query.value.trim()) void run()
  } else {
    clearTimeout(timer)
    controller?.abort()
    ++sequence
    pending.value = false
  }
})
watch([query, scope, mode], () => {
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
  const tasks: { kind: string; request: Promise<any> }[] = []
  if (scope.value === 'all' || scope.value === 'mail') {
    tasks.push({
      kind: 'mail',
      request: $fetch<any>('/api/mail', { query: { query: text, mode: mode.value, limit: 6 }, signal }),
    })
  }
  if (scope.value === 'all' || scope.value === 'contacts') {
    tasks.push({
      kind: 'contacts',
      request: $fetch<any>('/api/contacts', { query: { query: text, limit: 5 }, signal }),
    })
  }
  if (scope.value === 'all' || scope.value === 'calendar') {
    tasks.push({
      kind: 'calendar',
      request: $fetch<any>('/api/calendar', {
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
  const rows: any[] = []
  const notes: string[] = []
  const counts: Record<string, number> = {}
  responses.forEach((response, index) => {
    const kind = tasks[index]!.kind
    if (response.status === 'rejected') {
      notes.push(
        `${kind === 'mail' ? 'Mail' : kind === 'contacts' ? 'Contacts' : 'Calendar'} search unavailable. Try again.`,
      )
      return
    }
    const data = response.value
    counts[kind] = data.total
    for (const warning of data.warnings || []) notes.push(warning)
    if (kind === 'mail') {
      for (const row of data.messages) {
        rows.push({
          kind,
          key: `mail-${row.id}`,
          title: row.subject,
          detail: row.sender.replace(/<.*>/, '').replaceAll('"', ''),
          meta: row.folder,
          target: { view: 'mail', id: row.id, folder: row.folder },
        })
      }
    }
    if (kind === 'contacts') {
      for (const row of data.contacts) {
        rows.push({
          kind,
          key: `contact-${row.id}`,
          title: row.name || 'Unnamed contact',
          detail: [...row.emails, ...row.phones].join(' · '),
          meta: row.addressBook,
          target: { view: 'contacts', id: row.id },
        })
      }
    }
    if (kind === 'calendar') {
      for (const row of data.events) {
        rows.push({
          kind,
          key: `event-${row.id}`,
          title: row.summary || 'Untitled event',
          detail: row.location || row.calendar,
          meta: row.start.slice(0, 10),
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
function choose(index: number) {
  const match = matches.value[index]
  if (!match) return
  open.value = false
  emit('navigate', match.target)
}
function move(direction: number) {
  if (!matches.value.length) return
  active.value = (active.value + direction + matches.value.length) % matches.value.length
  document.getElementById(`archive-result-${active.value}`)?.scrollIntoView({ block: 'nearest' })
}
function enter() {
  if (active.value >= 0) choose(active.value)
  else void run()
}
function allResults(kind: 'mail' | 'calendar' | 'contacts') {
  open.value = false
  emit('navigate', { view: kind, query: query.value.trim(), mode: mode.value })
}
function groupTitle(kind: string) {
  return kind === 'mail' ? 'Mail' : kind === 'contacts' ? 'Contacts' : 'Calendar · past and next 6 months'
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Search your archive"
    description="Search indexed mail, contacts and calendar events. Use the arrow keys to choose a result, Enter to open it and Escape to close."
    :ui="{ overlay: 'spotlight-backdrop', content: 'spotlight-panel' }"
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
        <UIcon name="i-lucide-search" />
        <UInput
          ref="searchInput"
          v-model="query"
          autofocus
          autocomplete="off"
          :maxlength="1000"
          placeholder="Search mail, people, events…"
          aria-label="Search your archive"
          role="combobox"
          aria-controls="archive-search-results"
          aria-expanded="true"
          :aria-activedescendant="active >= 0 ? `archive-result-${active}` : undefined"
          variant="none"
          size="xl"
          class="spotlight-input"
          @keydown.down.prevent="move(1)"
          @keydown.up.prevent="move(-1)"
        />
        <UIcon v-if="pending" name="i-lucide-loader-circle" class="animate-spin muted" />
        <button type="button" class="spotlight-escape" aria-label="Close search" @click="open = false">
          <UKbd>Esc</UKbd>
        </button>
      </form>
      <div class="spotlight-filters">
        <UTabs
          v-model="scope"
          :items="scopes"
          :content="false"
          variant="link"
          size="sm"
          aria-label="Search category"
        />
        <USelect
          v-if="scope === 'all' || scope === 'mail'"
          v-model="mode"
          :items="[
            { label: 'Keyword', value: 'keyword' },
            { label: 'Semantic', value: 'semantic' },
            { label: 'Hybrid', value: 'hybrid' },
          ]"
          aria-label="Mail search mode"
          size="xs"
          variant="ghost"
          class="spotlight-mode"
        />
      </div>
      <div
        id="archive-search-results"
        class="spotlight-results"
        role="listbox"
        aria-label="Search results"
        :aria-busy="pending"
      >
        <div v-if="!query.trim()" class="spotlight-empty">
          <UIcon name="i-lucide-search" />
          <p>What are you looking for?</p>
          <span>Find a message, a person or an event.</span>
        </div>
        <div v-else-if="pending" class="spotlight-loading">
          <USkeleton v-for="n in 3" :key="n" class="h-12 w-full" /><span class="sr-only" role="status"
            >Searching your archive</span
          >
        </div>
        <template v-else-if="matches.length">
          <template v-for="(match, index) in matches" :key="match.key">
            <div v-if="index === 0 || matches[index - 1].kind !== match.kind" class="spotlight-group">
              {{ groupTitle(match.kind) }} <span>{{ totals[match.kind]?.toLocaleString('en-GB') }}</span>
            </div>
            <button
              :id="`archive-result-${index}`"
              type="button"
              :class="['spotlight-result', { active: index === active }]"
              role="option"
              :aria-selected="index === active"
              @pointermove="active = index"
              @click="choose(index)"
            >
              <UIcon
                :name="
                  match.kind === 'mail'
                    ? 'i-lucide-mail'
                    : match.kind === 'contacts'
                      ? 'i-lucide-user-round'
                      : 'i-lucide-calendar-days'
                "
              /><span class="spotlight-result-copy"
                ><strong>{{ match.title }}</strong
                ><span>{{ match.detail }}</span></span
              ><small>{{ match.meta }}</small
              ><UIcon v-if="index === active" name="i-lucide-corner-down-left" class="result-enter" />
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
          <p>No matches for “{{ query }}”</p>
          <span>Try fewer words or a different category.</span>
        </div>
      </div>
      <div v-if="warnings.length" class="spotlight-warnings" role="status">
        <p v-for="warning in warnings" :key="warning">{{ warning }}</p>
      </div>
      <div class="spotlight-footer">
        <span><UKbd>↑</UKbd><UKbd>↓</UKbd> navigate <UKbd>↵</UKbd> open</span
        ><button v-if="query.trim() && totals[viewAllKind]" type="button" @click="allResults(viewAllKind)">
          View all {{ viewAllKind }} results <UIcon name="i-lucide-arrow-right" /></button
        ><span v-else class="muted">{{
          props.view === 'mail' ? 'Searches all mail folders' : 'Your personal archive'
        }}</span>
      </div>
    </template>
  </UModal>
</template>
