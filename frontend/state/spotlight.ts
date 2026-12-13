// The archive search spotlight's state: the query, scope, mode and account, the three searches, the
// highlighted row and tile, and the recent searches kept on this device. shell/Spotlight.tsx draws it.
import { computed, effect, signal, Storage, untracked } from 'nsh'
import type { Schemas } from '../api/client'
import type { WorkspaceCore } from './core'

export type Scope = 'all' | 'mail' | 'contacts' | 'calendar'
export type Mode = 'keyword' | 'semantic' | 'hybrid'
export type Hit = { key: string; run: () => void }

export const scopeOrder: Scope[] = ['all', 'mail', 'contacts', 'calendar']
export const placeholders: Record<Scope, string> = {
  all: 'Search mail, people and events…', mail: 'Search mail…', contacts: 'Search people…', calendar: 'Search events…',
}
const recentKey = 'postroom.recent-searches'
/** Quick action tiles per row; Up and Down move a row. */
export const tileColumns = 4
/** How long typing pauses before mail is searched by meaning: each such search embeds the query. */
export const semanticPause = 300

export function createSpotlight(core: WorkspaceCore) {
  const open = core.spotlightOpen
  const query = signal('')
  const scope = signal<Scope>('all')
  // Hybrid combines exact words with meaning, so it is the most forgiving default.
  const mode = signal<Mode>('hybrid')
  /** One mail account's id, or 0 for all of them. */
  const account = signal(0)
  const active = signal(0)
  /** The highlighted Quick actions tile while the query is empty. */
  const tile = signal(0)
  const recent = signal<string[]>([])
  const term = computed(() => query().trim())
  // The term mail is searched by meaning with: the query once typing pauses, so a word typed letter
  // by letter is one semantic search, not one per letter. Clearing the query is immediate.
  const settled = signal('')
  effect(() => {
    const next = term()
    if (!next) return untracked(() => settled.set(''))
    const pause = setTimeout(() => settled.set(next), semanticPause)
    return () => clearTimeout(pause)
  })
  const mailTerm = () => mode() === 'keyword' ? term() : settled()
  const searchesMail = computed(() => scope() === 'all' || scope() === 'mail')
  const enabled = (which: Scope) => () => open() && term().length > 0 && (scope() === 'all' || scope() === which)
  const limit = () => scope() === 'all' ? 5 : 20
  const mail = core.queries.query(() => enabled('mail')() && mailTerm() ? ['spotlight', 'mail', mailTerm(), mode(), account(), limit()] : false,
    key => core.api.get('/api/messages', { query: { query: key[2] as string, mode: key[3] as Mode, limit: key[5] as number, ...(key[4] ? { accountId: key[4] as number } : {}) } }), { keepPrevious: true })
  const contacts = core.queries.query(() => enabled('contacts')() ? ['spotlight', 'contacts', term(), limit()] : false,
    key => core.api.get('/api/contacts', { query: { query: key[2] as string, limit: key[3] as number } }), { keepPrevious: true })
  const events = core.queries.query(() => enabled('calendar')() ? ['spotlight', 'calendar', term(), limit()] : false,
    key => core.api.get('/api/events', { query: { query: key[2] as string, limit: key[3] as number } }).then(r => Array.isArray(r) ? r : [] as Schemas['DavObject'][]), { keepPrevious: true })

  // Searches the user opened, newest first, kept on this device (the reference's localStorage list).
  void Storage.getItem(recentKey).then(saved => {
    const list = saved ? JSON.parse(saved) : []
    if (Array.isArray(list)) recent.set(list.filter(item => typeof item === 'string').slice(0, 5))
  }).catch(() => undefined)
  function remember() {
    const text = term()
    if (!text) return
    recent.set([text, ...recent().filter(item => item.toLowerCase() !== text.toLowerCase())].slice(0, 5))
    void Storage.setItem(recentKey, JSON.stringify(recent())).catch(() => undefined)
  }
  function forgetRecent() {
    recent.set([])
    void Storage.removeItem(recentKey).catch(() => undefined)
  }
  // Opening starts on the first tile, as the reference does.
  effect(() => { if (open()) untracked(() => tile.set(0)) })
  return { open, query, scope, mode, account, active, tile, recent, term, searchesMail, mail, contacts, events, remember, forgetRecent }
}

export type Spotlight = ReturnType<typeof createSpotlight>

/** The words of a query worth marking: two letters or more, as the reference's terms. */
export function searchTerms(query: string) {
  return query.trim().split(/\s+/).filter(word => word.length > 1).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
}

/** Splits `text` into plain and matching runs; matches sit at the odd indices. */
export function highlightRuns(text: string, terms: string[]) {
  if (!terms.length) return [{ text, hit: false }]
  return text.split(new RegExp(`(${terms.join('|')})`, 'gi')).map((part, i) => ({ text: part, hit: i % 2 === 1 })).filter(part => part.text)
}
