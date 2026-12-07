// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import InboxCardList from '../app/components/InboxCardList.vue'
import MailListTools from '../app/components/MailListTools.vue'
import type { BundleExpansion } from '../app/composables/useInboxBundles'
import { useInboxTriage, triageLabel, triageOutcome } from '../app/composables/useInboxTriage'
import {
  bundleCountDescription,
  bundleCountLabel,
  bundleKey,
  cardPageTotals,
  groupedSummary,
  inboxDayLabel,
  tagIcon,
  visibleCardMessages,
} from '../app/utils/inbox-cards'
import type { GroupedMailMessage, GroupedMailPage, MailTriageStatus } from '../app/types/api'

const swipeMode = vi.hoisted(() => ({ real: false }))
vi.mock('../app/composables/useNative', () => ({
  useNative: () => ({ touchMailSwipe: true, lightImpact: () => {} }),
}))
vi.mock('../app/composables/useNativeMailSwipe', async importActual => {
  const actual = await importActual<typeof import('../app/composables/useNativeMailSwipe')>()
  return {
    ...actual,
    useNativeMailSwipe: (...args: Parameters<typeof actual.useNativeMailSwipe>) =>
      swipeMode.real
        ? actual.useNativeMailSwipe(...args)
        : {
            supported: false,
            hint: ref(undefined),
            swipeActions: {},
            begin: () => {},
            move: () => {},
            finish: () => {},
            cancel: () => {},
            suppressClick: () => false,
          },
  }
})

const Checkbox = defineComponent({
  props: ['modelValue'],
  setup(props, { attrs }) {
    return () => h('button', { ...attrs, role: 'checkbox', 'aria-checked': props.modelValue }, 'Select')
  },
})
const Button = defineComponent({
  props: ['icon', 'loading', 'disabled', 'variant', 'color', 'size', 'trailingIcon'],
  setup(props, { attrs, slots }) {
    return () => h('button', { ...attrs, disabled: props.disabled }, slots.default?.())
  },
})
const Menu = defineComponent({
  props: ['items'],
  setup(props, { slots }) {
    return () =>
      h('div', { class: 'menu' }, [
        slots.default?.(),
        ...(props.items as { label: string; onSelect?: () => void }[][])
          .flat()
          .map(item => h('button', { class: 'menu-item', onClick: () => item.onSelect?.() }, item.label)),
      ])
  },
})
const stubs = {
  UCheckbox: Checkbox,
  UButton: Button,
  UDropdownMenu: Menu,
  UIcon: true,
  USkeleton: true,
  UAlert: true,
}
let wrapper: VueWrapper
afterEach(() => {
  wrapper?.unmount()
  vi.unstubAllGlobals()
})

const message = (id: number, extra: Partial<GroupedMailMessage> = {}): GroupedMailMessage => ({
  id,
  mailAccountId: 1,
  date: `2026-12-06T0${id}:00:00.000Z`,
  sender: `Sender ${id} <s${id}@example.test>`,
  subject: `Subject ${id}`,
  highlight: null,
  snippet: 'Preview text',
  unread: false,
  starred: false,
  hasAttachments: false,
  tags: [],
  tagCount: 0,
  ...extra,
})
const purchases = {
  kind: 'bundle' as const,
  tag: { id: 7, name: 'Purchases', color: 'emerald' as const },
  newest: {
    id: 5,
    mailAccountId: 1,
    date: '2026-12-06T05:00:00.000Z',
    sender: 'Kiln <k@example.test>',
    subject: 'Order confirmed',
    highlight: null,
  },
  total: 3,
  unread: 2,
  starred: true,
}
// A winning tag with one message on the day arrives as an ordinary row that keeps its tag.
const single = {
  kind: 'message' as const,
  message: message(9, {
    subject: 'Your scarf is on its way',
    tags: [{ id: 8, name: 'Deliveries', color: 'teal', state: 'accepted' }],
    tagCount: 1,
  }),
}
const page: GroupedMailPage = {
  days: [
    {
      day: '2026-12-06',
      continued: false,
      total: 5,
      unread: 3,
      rows: [purchases, { kind: 'message', message: message(1, { unread: true }) }, single],
    },
    {
      day: '2026-12-05',
      continued: false,
      total: 1,
      unread: 0,
      rows: [{ kind: 'message', message: message(2) }],
    },
  ],
  nextCursor: null,
}
// 22:00 UTC on 6 December is 23:00 in Copenhagen: the 6th is today.
const now = Date.parse('2026-12-06T22:00:00Z')

function cardList(expansions = new Map<string, BundleExpansion>(), selected: number[] = []) {
  wrapper = mount(InboxCardList, {
    attachTo: document.body,
    props: { page, expansions, selected, referenceTime: now, triage: true },
    global: { stubs },
  })
  return wrapper
}

describe('card inbox helpers', () => {
  it('labels days from the display zone', () => {
    expect(inboxDayLabel('2026-12-06', now)).toBe('Today')
    expect(inboxDayLabel('2026-12-05', now)).toBe('Yesterday')
    expect(inboxDayLabel('2026-12-02', now)).toBe('Wednesday')
    expect(inboxDayLabel('2026-11-20', now)).toBe('Fri 20 Nov')
    expect(inboxDayLabel('2025-11-20', now)).toBe('Thu 20 Nov 2025')
    // Just after midnight in Copenhagen, the UTC date is still the day before.
    expect(inboxDayLabel('2026-12-07', Date.parse('2026-12-06T23:30:00Z'))).toBe('Today')
  })

  it('shows new counts, else totals, and describes both', () => {
    expect(bundleCountLabel({ total: 12, unread: 2 })).toBe('2 new')
    expect(bundleCountLabel({ total: 1200, unread: 0 })).toBe('1,200')
    expect(bundleCountDescription({ total: 12, unread: 2 })).toBe('12 messages, 2 unread')
    expect(bundleCountDescription({ total: 1, unread: 0 })).toBe('1 message')
  })

  it('finds icons for starter tags, library presets and custom tags', () => {
    expect(tagIcon('purchases')).toBe('i-lucide-shopping-bag')
    expect(tagIcon('Deliveries')).toBe('i-lucide-package')
    expect(tagIcon('Garden')).toBe('i-lucide-tag')
  })

  it('flattens single rows and open bundles in display order, and counts continued days once', () => {
    const members = (day: string, tagId: number) =>
      day === '2026-12-06' && tagId === 7 ? [message(5), message(4)] : undefined
    expect(visibleCardMessages(page, members).map(row => row.id)).toEqual([5, 4, 1, 9, 2])
    expect(visibleCardMessages(page, () => undefined).map(row => row.id)).toEqual([1, 9, 2])
    const continued = { ...page, days: [...page.days, { ...page.days[1]!, continued: true, rows: [] }] }
    expect(cardPageTotals(continued)).toEqual({ days: 2, total: 6, unread: 3 })
  })

  it('maps card rows to list summaries with flags and an attachment marker', () => {
    const summary = groupedSummary(
      message(3, { unread: false, starred: true, hasAttachments: true }),
      'INBOX',
    )
    expect(summary.flags).toEqual(['\\Seen', '\\Flagged'])
    expect(summary.attachments).toHaveLength(1)
    expect(summary.attachments[0]?.inline).toBe(false)
    expect(groupedSummary(message(4, { unread: true }), 'INBOX').flags).toEqual([])
  })
})

describe('InboxCardList', () => {
  it('renders day headings, bundles and single rows with accessible counts', () => {
    const list = cardList()
    const headings = list.findAll('h2').map(heading => heading.text())
    expect(headings).toEqual(['Today', 'Yesterday'])
    const toggle = list.get('.inbox-bundle-toggle')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.attributes('aria-label')).toBe('Purchases, 3 messages, 2 unread. Expand bundle')
    expect(toggle.text()).toContain('2 new')
    expect(list.findAll('.inbox-bundle-star')).toHaveLength(1)
    expect(list.get('.inbox-bundle-latest').text()).toContain('Order confirmed')
    expect(list.findAll('[data-message-id]').map(row => row.attributes('data-message-id'))).toEqual([
      '1',
      '9',
      '2',
    ])
  })

  it('expands in place on the header and opens a lone tagged message as a row', async () => {
    const list = cardList()
    await list.get('.inbox-bundle-toggle').trigger('click')
    expect(list.emitted('toggle')).toEqual([['2026-12-06', 7]])
    await list.get('.inbox-bundle-latest').trigger('click')
    expect(list.emitted('toggle')).toHaveLength(2)
    expect(list.findAll('.inbox-bundle')).toHaveLength(1)
    const lone = list.get('[data-message-id="9"]')
    expect(lone.text()).toContain('Deliveries')
    await lone.trigger('click')
    expect(list.emitted('read')).toEqual([[9]])
  })

  it('shows members of an open bundle and keeps selection on real message IDs', async () => {
    const expansion: BundleExpansion = {
      day: '2026-12-06',
      tagId: 7,
      messages: [message(5, { unread: true }), message(4)],
      nextCursor: 'next',
      loading: false,
      error: '',
    }
    const list = cardList(new Map([[bundleKey('2026-12-06', 7), expansion]]))
    expect(list.get('.inbox-bundle-toggle').attributes('aria-expanded')).toBe('true')
    const controls = list.get('.inbox-bundle-toggle').attributes('aria-controls')
    expect(list.find(`#${controls}`).exists()).toBe(true)
    expect(list.findAll('[data-message-id]').map(row => row.attributes('data-message-id'))).toEqual([
      '5',
      '4',
      '1',
      '9',
      '2',
    ])
    await list.get('[data-message-id="5"]').trigger('click', { metaKey: true })
    await list.get('[data-message-id="1"]').trigger('click', { shiftKey: true })
    expect(list.emitted('select')?.at(-1)).toEqual([[5, 4, 1]])
    await list.get('[data-message-id="4"]').trigger('keydown', { key: 'ArrowDown' })
    expect(list.emitted('read')?.at(-1)).toEqual([1])
    const more = list.findAll('button').find(button => button.text() === 'Show more Purchases')
    await more!.trigger('click')
    expect(list.emitted('more')).toEqual([['2026-12-06', 7]])
  })

  it('offers Mark all done per day and Archive N from the bundle menu', async () => {
    const list = cardList()
    // A day with one message has nothing to mark in bulk.
    expect(list.find('[aria-label="Mark all done for Yesterday: review Archive"]').exists()).toBe(false)
    await list.get('[aria-label="Mark all done for Today: review Archive"]').trigger('click')
    expect(list.emitted('markDay')?.[0]?.[0]).toMatchObject({ day: '2026-12-06' })
    const items = list.findAll('.menu-item')
    expect(items.map(item => item.text())).toContain('Archive 3…')
    await items.find(item => item.text() === 'Archive 3…')!.trigger('click')
    expect(list.emitted('archiveBundle')?.[0]?.[1]).toMatchObject({ tag: { id: 7 } })
    await items.find(item => item.text() === 'View all with this tag')!.trigger('click')
    expect(list.emitted('viewTag')).toEqual([[7]])
  })

  it('opens the bundle Archive review from a left swipe, never archiving by itself', async () => {
    swipeMode.real = true
    // Bundle swipes work on any touch screen.
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }))
    try {
      const list = cardList()
      await flushPromises()
      const head = list.get('.inbox-bundle-head')
      const touch = (x: number) => ({
        pointerType: 'touch',
        isPrimary: true,
        pointerId: 3,
        clientX: x,
        clientY: 200,
      })
      await head.trigger('pointerdown', touch(300))
      await head.trigger('pointermove', touch(330))
      expect(list.find('.native-swipe-hint').exists()).toBe(false)
      await head.trigger('pointermove', touch(200))
      expect(list.get('.native-swipe-hint').text()).toBe('Archive 3…')
      await head.trigger('pointerup', touch(200))
      expect(list.emitted('archiveBundle')).toHaveLength(1)
      expect(list.emitted('archiveBundle')?.[0]?.[1]).toMatchObject({ tag: { id: 7 } })
      expect(list.emitted('swipe')).toBeUndefined()
      // The click that ends the swipe does not also expand the bundle.
      await list.get('.inbox-bundle-toggle').trigger('click', { detail: 1 })
      expect(list.emitted('toggle')).toBeUndefined()
      await head.trigger('pointerdown', touch(300))
      await head.trigger('pointermove', touch(260))
      await head.trigger('pointerup', touch(260))
      expect(list.emitted('archiveBundle')).toHaveLength(1)
    } finally {
      swipeMode.real = false
      vi.unstubAllGlobals()
    }
  })

  it('names a continued day', () => {
    wrapper = mount(InboxCardList, {
      props: {
        page: { ...page, days: [{ ...page.days[0]!, continued: true }] },
        expansions: new Map(),
        selected: [],
        referenceTime: now,
      },
      global: { stubs },
    })
    expect(wrapper.get('h2').text()).toBe('Todaycontinued')
    expect(wrapper.find('.inbox-day-done').exists()).toBe(false)
  })
})

describe('MailListTools', () => {
  const tags = [
    { id: 7, name: 'Purchases', color: 'emerald' as const, count: 4 },
    { id: 3, name: 'Finance', color: 'amber' as const, count: 0 },
  ]
  it('filters by tag, clears it, opens Needs review and switches the view', async () => {
    wrapper = mount(MailListTools, {
      props: { tags, reviewCount: 12, reviewActive: false, view: 'cards' },
      global: { stubs },
    })
    expect(wrapper.get('[aria-label="Needs review, 12 messages"]').text()).toContain('12')
    await wrapper
      .findAll('.menu-item')
      .find(item => item.text() === 'Finance')!
      .trigger('click')
    expect(wrapper.emitted('tag')).toEqual([[3]])
    await wrapper.get('[aria-label="Needs review, 12 messages"]').trigger('click')
    expect(wrapper.emitted('review')).toHaveLength(1)
    const classic = wrapper.findAll('[role="group"] button').find(button => button.text() === 'Classic')
    await classic!.trigger('click')
    expect(wrapper.emitted('view')).toEqual([['classic']])
    await wrapper.setProps({ tagFilter: 3, view: undefined })
    expect(wrapper.find('[role="group"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Tag filter: Finance. Change tag filter"]').exists()).toBe(true)
    await wrapper
      .findAll('.menu-item')
      .find(item => item.text() === 'Clear tag filter')!
      .trigger('click')
    expect(wrapper.emitted('tag')?.at(-1)).toEqual([undefined])
  })
})

describe('Mark all done', () => {
  const status = (extra: Partial<MailTriageStatus> = {}): MailTriageStatus => ({
    id: 'op',
    scope: { day: '2026-12-06' },
    accounts: [{ mailAccountId: 1, archiveFolder: 'Archive', eligible: 150, pinned: 2, unavailable: 0 }],
    eligible: 150,
    pinned: 2,
    unavailable: 0,
    confirmed: false,
    expiresAt: 0,
    expired: false,
    archived: 0,
    skipped: 0,
    failed: 0,
    uncertain: 0,
    remaining: 150,
    nextBatch: 1,
    undoActionIds: [],
    ...extra,
  })

  it('names the exact count and target, and summarizes partial results', () => {
    expect(triageLabel(12, { day: '2026-12-06', dayLabel: 'Today' })).toBe(
      'Archive 12 unstarred messages from Today',
    )
    expect(triageLabel(1, { day: '2026-12-06', dayLabel: 'Today', bundle: 'Purchases' })).toBe(
      'Archive 1 unstarred Purchases message from Today',
    )
    expect(triageOutcome({ archived: 11, skipped: 1, failed: 0, uncertain: 0 })).toBe(
      '11 archived · 1 changed since review',
    )
  })

  it('previews, then runs every batch of the snapshot and offers Undo for the confirmed ones', async () => {
    const toasts: { title: string; actions?: { onClick: () => void }[] }[] = []
    vi.stubGlobal('useToast', () => ({
      add: (toast: (typeof toasts)[number]) => (toasts.push(toast), { id: 1 }),
      remove: () => {},
    }))
    const calls: [string, unknown][] = []
    vi.stubGlobal('$fetch', async (url: string, options?: { body?: unknown }) => {
      calls.push([url, options?.body])
      if (url === '/api/mail/triage/preview') return status()
      if (url === '/api/mail/triage/op/execute') {
        const batch = (options?.body as { batch: number }).batch
        return batch === 1
          ? status({ confirmed: true, archived: 100, remaining: 50, nextBatch: 2, undoActionIds: ['a1'] })
          : status({
              confirmed: true,
              archived: 149,
              skipped: 1,
              remaining: 0,
              nextBatch: null,
              undoActionIds: ['a1', 'a2'],
            })
      }
      if (url.startsWith('/api/mail/actions/')) return { state: 'done', changes: [], failures: [] }
      throw new Error(url)
    })
    const changed = vi.fn(async () => {})
    const triage = useInboxTriage(changed)
    await triage.preview({ day: '2026-12-06', bundleTagId: 7 }, { day: '2026-12-06', dayLabel: 'Today' })
    expect(triage.phase.value).toBe('review')
    expect(calls[0]).toEqual(['/api/mail/triage/preview', { day: '2026-12-06', bundleTagId: 7 }])
    await triage.confirm()
    expect(calls.filter(call => call[0].endsWith('/execute')).map(call => call[1])).toEqual([
      { batch: 1 },
      { batch: 2 },
    ])
    expect(triage.phase.value).toBe('done')
    expect(changed).toHaveBeenCalled()
    expect(toasts[0]?.title).toBe('149 archived · 1 changed since review')
    toasts[0]!.actions![0]!.onClick()
    await flushPromises()
    const undo = calls.filter(call => call[0].endsWith('/undo'))
    expect(undo.map(call => call[0])).toEqual(['/api/mail/actions/a1/undo', '/api/mail/actions/a2/undo'])
    expect(toasts.at(-1)?.title).toBe('Archive undone')
  })

  it('stops on a failure, keeps the partial result and resumes with the same snapshot', async () => {
    vi.stubGlobal('useToast', () => ({ add: () => ({ id: 1 }), remove: () => {} }))
    let fail = true
    vi.stubGlobal('$fetch', async (url: string) => {
      if (url === '/api/mail/triage/preview') return status()
      if (url === '/api/mail/triage/op') {
        return status({ confirmed: true, archived: 100, remaining: 50, nextBatch: 2 })
      }
      if (url.endsWith('/execute')) {
        if (!fail) return status({ confirmed: true, archived: 150, remaining: 0, nextBatch: null })
        fail = false
        throw Object.assign(new Error('Mail server unavailable'), { statusCode: 502 })
      }
      throw new Error(url)
    })
    const triage = useInboxTriage(async () => {})
    await triage.preview({ day: '2026-12-06' }, { day: '2026-12-06', dayLabel: 'Today' })
    await triage.confirm()
    expect(triage.phase.value).toBe('error')
    expect(triage.error.value).not.toBe('')
    await triage.resume()
    expect(triage.phase.value).toBe('done')
    expect(triage.status.value?.archived).toBe(150)
  })
})
