// The archive search spotlight, the reference's ArchiveSearch: one query across mail, contacts and
// calendar, with scope tabs, search modes and keyboard navigation. With no query it shows Quick
// actions, Recent searches and what is Coming up. Enter on mail without a pick shows every mail
// match in the list ("View all"). On a phone it is a page of its own, with a back arrow. Its state is
// state/spotlight.ts and its rows are shell/spotlightRows.tsx.
import { computed, effect, keymap, signal, Scroll, untracked, View } from 'nsh'
import { Text } from '../ui/text'
import { Dialog, Input } from 'nsh/base'
import { tip } from '../ui/tooltip'
import type { ImageAsset, InputRef, ViewRef } from 'nsh/types'
import type { Schemas } from '../api/client'
import type { MailSummary } from '../api/types'
import layers from '../assets/icons/layers.svg'
import mailIcon from '../assets/icons/mail.svg'
import mailsIcon from '../assets/icons/mails.svg'
import inboxIcon from '../assets/icons/inbox.svg'
import contactIcon from '../assets/icons/contact-round.svg'
import calendarIcon from '../assets/icons/calendar-days.svg'
import todayIcon from '../assets/icons/calendar-check.svg'
import activityIcon from '../assets/icons/activity.svg'
import paletteIcon from '../assets/icons/palette.svg'
import plugIcon from '../assets/icons/plug.svg'
import historyIcon from '../assets/icons/history.svg'
import keywordIcon from '../assets/icons/text-search.svg'
import semanticIcon from '../assets/icons/sparkles.svg'
import hybridIcon from '../assets/icons/link-2.svg'
import arrowLeft from '../assets/icons/arrow-left.svg'
import warning from '../assets/icons/triangle-alert.svg'
import searchIcon from '../assets/icons/search.svg'
import searchX from '../assets/icons/search-x.svg'
import alertIcon from '../assets/icons/circle-alert.svg'
import closeIcon from '../assets/icons/x.svg'
import { eventMoment } from '../data/calendar'
import { mailListDate, messageSender } from '../data/mail'
import { placeholders, scopeOrder, searchTerms, tileColumns } from '../state/spotlight'
import type { Hit, Mode, Scope, Spotlight } from '../state/spotlight'
import { DateTile, Heading, Row, Section } from './spotlightRows'
import { Skeleton } from '../ui/layout'
import { useWorkspace } from '../state/workspace'
import { Button, recentTrigger, restoreFocus, Select } from '../ui/controls'
import { Avatar, Icon, Kbd, Spacer } from '../ui/primitives'
import { isPhone, tokenColor, elevation, focusRing, scrim } from '../ui/theme'
import { formatCount, shortMonths } from '../data/format'
import { keyLabel } from '../data/keys'
import { zonedParts } from '../data/time'
import { lookClass } from '../ui/look'

export function SpotlightDialog(props: { spotlight: Spotlight; help: () => void }) {
  const workspace = useWorkspace()
  const s = props.spotlight
  let input: InputRef | undefined
  const refs = new Map<string, ViewRef>()
  const terms = computed(() => searchTerms(s.query()))
  const accounts = () => workspace.mail.accounts.data() ?? []
  const several = () => accounts().length > 1
  const accountLabel = (id?: number | null) => {
    const found = accounts().find(a => a.id === id)
    return found ? found.label || found.email || '' : ''
  }
  // A section that failed shows nothing; the failure is noted below the results.
  const mailRows = () => s.mail.error() ? [] : (s.mail.data()?.messages ?? []) as MailSummary[]
  const contactRows = () => s.contacts.error() ? [] : s.contacts.data() ?? []
  const eventRows = () => s.events.error() ? [] : s.events.data() ?? []
  const searched = () => [
    ...(s.searchesMail() ? [{ label: 'Mail', query: s.mail }] : []),
    ...(s.scope() === 'all' || s.scope() === 'contacts' ? [{ label: 'People', query: s.contacts }] : []),
    ...(s.scope() === 'all' || s.scope() === 'calendar' ? [{ label: 'Events', query: s.events }] : []),
  ]
  const pending = () => searched().some(item => item.query.fetching())
  const failed = () => searched().length > 0 && searched().every(item => !!item.query.error())
  const warnings = () => [
    ...searched().filter(item => item.query.error()).map(item => `${item.label} search is unavailable right now.`),
    ...(s.mail.error() ? [] : s.mail.data()?.warnings ?? []),
  ]
  const tryAgain = () => { for (const item of searched()) void item.query.refetch() }
  const close = () => s.open.set(false)
  const visit = (run: () => void) => { close(); run() }
  const showHelp = () => { close(); props.help() }
  const viewAllMail = () => visit(() => {
    s.remember()
    if (s.account()) workspace.mail.chooseMailbox({ kind: 'all', mailAccountId: s.account() })
    else workspace.go('mail')
    workspace.mail.search.set(s.term())
  })
  const viewAllContacts = () => visit(() => {
    s.remember()
    workspace.go('contacts')
    workspace.contacts.filter.set(s.term())
  })
  // The calendar has no search list of its own: View all opens the calendar on the first match's day.
  const viewAllEvents = () => visit(() => {
    s.remember()
    const first = eventRows().map(eventStart).find(Boolean)
    workspace.go('calendar')
    if (first) workspace.calendar.selectDay(first.slice(0, 10))
  })
  const openMail = (id: number, placementId?: number) => visit(() => { s.remember(); workspace.mail.open(id, placementId) })
  const openEvent = (id: string) => visit(() => { s.remember(); workspace.navigate({ view: 'calendar', entityId: id }) })
  const openContact = (id: string) => visit(() => { s.remember(); workspace.navigate({ view: 'contacts', entityId: id }) })
  const hits = computed<Hit[]>(() => [
    ...mailRows().map(m => ({ key: 'mail-' + m.placementId, run: () => openMail(m.id, m.placementId) })),
    ...eventRows().map(e => ({ key: 'event-' + e.id, run: () => openEvent(String(e.id)) })),
    ...contactRows().map(c => ({ key: 'contact-' + c.id, run: () => openContact(String(c.id)) })),
  ])
  const selected = (key: string) => hits()[s.active()]?.key === key

  const quickActions: { label: string; icon: ImageAsset; run: () => void }[] = [
    { label: 'Inbox', icon: inboxIcon, run: () => workspace.mail.chooseMailbox({ kind: 'folder', folder: 'INBOX' }) },
    { label: 'All mail', icon: mailsIcon, run: () => workspace.mail.chooseMailbox({ kind: 'all' }) },
    { label: 'Needs review', icon: semanticIcon, run: () => workspace.mail.chooseMailbox({ kind: 'review' }) },
    { label: 'Today', icon: todayIcon, run: () => { workspace.go('calendar'); workspace.calendar.goToday() } },
    { label: 'Contacts', icon: contactIcon, run: () => workspace.go('contacts') },
    { label: 'Activity', icon: activityIcon, run: () => workspace.go('activity') },
    { label: 'Appearance', icon: paletteIcon, run: () => workspace.settings.open('appearance') },
    { label: 'Connect MCP', icon: plugIcon, run: () => workspace.go('mcp') },
  ]
  /** The next two weeks, the reference's Coming up: four events at most. */
  const upcoming = computed(() => {
    const now = workspace.now()
    const until = now + 14 * 86_400_000
    return (workspace.calendar.upcoming.data() ?? []).filter(event => {
      const start = Date.parse(event.start)
      return !Number.isFinite(start) || (start < until && Date.parse(event.end) > now)
    }).slice(0, 4)
  })

  const moveTile = (delta: number) => {
    s.tile.set(Math.min(quickActions.length - 1, Math.max(0, s.tile() + delta)))
    refs.get('tile-' + s.tile())?.reveal({ vertical: 'nearest' })
  }
  const move = (direction: number) => {
    if (!s.term()) return moveTile(direction * tileColumns)
    if (!hits().length) return
    s.active.set((s.active() + direction + hits().length) % hits().length)
    // The keyboard's pick stays in view as it moves through a long list.
    refs.get(hits()[s.active()]!.key)?.reveal({ vertical: 'nearest' })
  }
  const cycleScope = (direction: number) => s.scope.set(scopeOrder[(scopeOrder.indexOf(s.scope()) + direction + scopeOrder.length) % scopeOrder.length]!)
  const enter = () => {
    if (!s.term()) return visit(quickActions[s.tile()]!.run)
    const hit = hits()[s.active()]
    if (hit) { hit.run(); return }
    if (s.scope() === 'contacts') viewAllContacts()
    else if (s.scope() === 'calendar') viewAllEvents()
    else viewAllMail()
  }
  // The keys bind only while the spotlight is open, so they never take Return or the arrows from the
  // page. Escape closes it and Ctrl+Tab (Shift for back) steps through the categories from anywhere
  // in it; Tab is left to move the focus, so the keyboard reaches Close, the account, the modes and
  // the shortcuts link. The arrows and Return drive the results only while the query field has the
  // focus: on a focused control Return presses it. Left and Right move the tiles while the query is
  // empty; with a query they move the caret.
  const empty = computed(() => !s.term())
  const typing = signal(true)
  effect(() => {
    if (!s.open()) return
    untracked(() => typing.set(true))
    // What opened it (the search field, the phone's search button) gets the focus back as it closes.
    const opener = recentTrigger()
    const release = keymap.bind({
      escape: close,
      'ctrl+tab': () => cycleScope(1),
      'ctrl+shift+tab': () => cycleScope(-1),
    }, { when: 'always' })
    return () => { release(); refs.clear(); restoreFocus(opener) }
  })
  effect(() => {
    if (!s.open() || !typing()) return
    const tiles = empty()
    return untracked(() => keymap.bind({
      down: () => move(1),
      up: () => move(-1),
      enter,
      ...(tiles ? { left: () => moveTile(-1), right: () => moveTile(1) } : {}),
    }, { when: 'always', overFocused: true }))
  })
  // A new query, category or result list starts at the first result.
  effect(() => { s.query(); s.scope(); untracked(() => s.active.set(0)) })
  effect(() => { if (s.active() >= hits().length) untracked(() => s.active.set(0)) })

  const tabs: { value: Scope; label: string; icon: any; count: () => number | undefined }[] = [
    { value: 'all', label: 'All', icon: layers, count: () => undefined },
    { value: 'mail', label: 'Mail', icon: mailIcon, count: () => s.mail.error() ? undefined : s.mail.data()?.total ?? mailRows().length },
    { value: 'contacts', label: 'Contacts', icon: contactIcon, count: () => contactRows().length },
    { value: 'calendar', label: 'Calendar', icon: calendarIcon, count: () => eventRows().length },
  ]
  const modes: { value: Mode; label: string; icon: any; hint: string }[] = [
    { value: 'keyword', label: 'Keyword', icon: keywordIcon, hint: 'Exact words' },
    { value: 'semantic', label: 'Semantic', icon: semanticIcon, hint: 'By meaning' },
    { value: 'hybrid', label: 'Hybrid', icon: hybridIcon, hint: 'Both combined' },
  ]
  const eventStart = (e: Schemas['DavObject']) => e.summary.fields.kind === 'calendar' ? e.summary.fields.start?.value : undefined
  const footerContext = () => {
    const where = s.searchesMail() && s.account() ? accountLabel(s.account())
      : workspace.view() === 'mail' && s.searchesMail() ? 'All mail folders' : 'Your whole archive'
    const how = s.searchesMail() ? modes.find(m => m.value === s.mode())!.label : 'Keyword'
    return `${where} · ${how}`
  }

  const scopeTabs = () => tabs.map(tab => <View role="tab" focusable testID={'spotlight-scope-' + tab.value} accessibilityLabel={tab.label} accessibilityState={{ selected: s.scope() === tab.value }} onPress={() => s.scope.set(tab.value)}
    class={lookClass(focusRing + ' ' + ('flex-row items-center gap-1.5 min-h-8 px-2.5 rounded-control border ' + (s.scope() === tab.value ? 'bg-active border-selected-ring' : 'border-transparent hover:bg-hover')))}>
    <Icon src={tab.icon} size={14} color={s.scope() === tab.value ? tokenColor('primary') : undefined} />
    <Text class={'text-small ' + (s.scope() === tab.value ? 'font-semibold text-primary' : 'text-foreground-strong')}>{tab.label}</Text>
    {tab.count() === undefined || !s.term() ? null : <View class="px-1.5 rounded-[5px] bg-muted"><Text class="text-tiny text-muted-foreground">{formatCount(tab.count()!)}</Text></View>}
  </View>)
  const modeSwitch = () => <View testID="spotlight-modes" class={lookClass("flex-row items-center gap-0.5 rounded-control bg-muted p-0.5")}>
    {modes.map(m => <View role="button" focusable testID={'spotlight-mode-' + m.value} accessibilityLabel={m.label} tooltip={tip(`${m.label}: ${m.hint}`)}
      accessibilityState={{ selected: s.mode() === m.value }} onPress={() => s.mode.set(m.value)}
      class={lookClass(focusRing + ' ' + ('flex-row items-center gap-1.5 min-h-7 px-2.5 rounded-[6px] ' + (s.mode() === m.value ? 'bg-card shadow-sm' : 'hover:bg-hover')))}>
      <Icon src={m.icon} size={13} />
      {isPhone() ? null : <Text class={'text-small ' + (s.mode() === m.value ? 'font-semibold text-foreground-strong' : 'text-muted-foreground')}>{m.label}</Text>}
    </View>)}
  </View>
  const accountPicker = () => <Select testID="spotlight-account" label="Mail account" class="w-[180px]" value={String(s.account())} change={value => s.account.set(Number(value))}
    items={[{ value: '0', label: 'All accounts' }, ...accounts().map(a => ({ value: String(a.id), label: accountLabel(a.id) }))]} />

  const start = () => <View testID="spotlight-start" class="gap-4 px-4 py-3">
    <View class="gap-1">
      <Heading label="Quick actions" />
      <View class="flex-row flex-wrap">
        {quickActions.map((item, index) => <View style={{ width: '25%' }} class={isPhone() ? 'p-0.5' : 'p-1'}>
          <View ref={ref => refs.set('tile-' + index, ref)} role="button" focusable testID={'quick-action-' + index} accessibilityLabel={item.label}
            accessibilityState={{ selected: s.tile() === index }} onPress={() => visit(item.run)} onMouseEnter={() => s.tile.set(index)}
            class={lookClass(focusRing + ' ' + ('flex-1 items-center gap-1.5 rounded-control border ' + (isPhone() ? 'px-0.5 py-2.5 ' : 'px-1 py-3 ') + (s.tile() === index ? 'bg-active border-selected-ring' : 'border-border hover:bg-hover')))}>
            <Icon src={item.icon} size={18} color={s.tile() === index ? tokenColor('primary') : undefined} />
            {/* A phone's tile is too narrow for "Needs review" on one line: it wraps at the space, a size
                smaller so one word ("Appearance") still fits, and the row's tiles grow alike. */}
            <Text class={'text-center ' + (isPhone() ? 'text-meta line-clamp-2 ' : 'text-small truncate ') + (s.tile() === index ? 'font-semibold text-primary' : 'text-foreground-strong')}>{item.label}</Text>
          </View>
        </View>)}
      </View>
    </View>
    <View class={isPhone() ? 'gap-4' : 'flex-row gap-6'}>
      <View testID="spotlight-recent" class="flex-1 min-w-0 gap-0.5">
        <Heading label="Recent searches" action={s.recent().length ? { label: 'Clear', press: s.forgetRecent, testID: 'spotlight-recent-clear' } : undefined} />
        {s.recent().map(item => <View role="button" focusable accessibilityLabel={'Search for ' + item} onPress={() => s.query.set(item)}
          class={lookClass(focusRing + ' flex-row items-center gap-2 min-h-8 px-1.5 rounded-row hover:bg-hover')}>
          <Icon src={historyIcon} size={14} />
          <Text class="flex-1 min-w-0 text-small text-foreground-strong truncate">{item}</Text>
        </View>)}
        {s.recent().length ? null : <Text class="px-1 py-1 text-small text-muted-foreground">Searches you open appear here.</Text>}
      </View>
      <View testID="spotlight-upcoming" class="flex-1 min-w-0 gap-0.5">
        <Heading label="Coming up" />
        {upcoming().map(event => {
          const moment = eventMoment(event.start)
          return <View role="button" focusable testID={'spotlight-upcoming-' + event.id} accessibilityLabel={event.summary || 'Untitled event'}
            onPress={() => visit(() => workspace.navigate({ view: 'calendar', entityId: event.id }))}
            class={lookClass(focusRing + ' flex-row items-center gap-2.5 px-1.5 py-1 rounded-row hover:bg-hover')}>
            <DateTile day={moment.day} />
            <Text class="flex-1 min-w-0 text-small font-medium text-foreground-strong truncate">{event.summary || 'Untitled event'}</Text>
            <Text class="text-meta text-muted-foreground tabular-nums">{event.allDay ? 'All day' : moment.clock}</Text>
          </View>
        })}
        {upcoming().length ? null : <Text class="px-1 py-1 text-small text-muted-foreground">Nothing in the next two weeks.</Text>}
      </View>
    </View>
  </View>

  const results = () => <>
    {mailRows().length ? <Section label="Mail" icon={mailIcon} count={s.mail.data()?.total ?? mailRows().length} viewAll={viewAllMail} testID="spotlight-all-mail">
      {mailRows().map(m => <Row ref={ref => refs.set('mail-' + m.placementId, ref)} testID={'spotlight-mail-' + m.id} selected={selected('mail-' + m.placementId)} press={() => openMail(m.id, m.placementId)}
        lead={<Avatar name={messageSender(m).name} size={34} />} title={m.subject || '(No subject)'} terms={terms()}
        caption={[messageSender(m).name, several() && !s.account() ? accountLabel(m.accountId) : ''].filter(Boolean).join(' · ')}
        meta={m.sentAt != null ? mailListDate(m.sentAt, workspace.now()) : m.folder} />)}
    </Section> : null}
    {eventRows().length ? <Section label="Events" icon={calendarIcon} count={eventRows().length} viewAll={viewAllEvents} testID="spotlight-all-events">
      {eventRows().map(e => {
        const fields = e.summary.fields
        const start = eventStart(e)
        return <Row ref={ref => refs.set('event-' + e.id, ref)} testID={'spotlight-event-' + e.id} selected={selected('event-' + e.id)} press={() => openEvent(String(e.id))}
          lead={<DateTile date={start} />} title={e.summary.title || 'Untitled event'} terms={terms()} caption={[start?.slice(11, 16), fields.kind === 'calendar' ? fields.location : null].filter(Boolean).join(' · ')} meta={e.collection_name} />
      })}
    </Section> : null}
    {contactRows().length ? <Section label="People" icon={contactIcon} count={contactRows().length} viewAll={viewAllContacts} testID="spotlight-all-contacts">
      {contactRows().map(c => {
        const fields = c.summary.fields
        return <Row ref={ref => refs.set('contact-' + c.id, ref)} testID={'spotlight-contact-' + c.id} selected={selected('contact-' + c.id)} press={() => openContact(String(c.id))}
          lead={<Avatar name={c.summary.title} size={34} />} title={c.summary.title} terms={terms()}
          caption={fields.kind === 'contact' ? [fields.emails[0], fields.organization].filter(Boolean).join(' · ') : ''} />
      })}
    </Section> : null}
  </>

  const hasQuery = computed(() => !!s.query())
  const bodyMode = computed<'start' | 'results' | 'loading' | 'error' | 'empty'>(() =>
    !s.term() ? 'start' : hits().length ? 'results' : pending() ? 'loading' : failed() ? 'error' : 'empty')
  const body = () => {
    const mode = bodyMode()
    if (mode === 'start') return start()
    if (mode === 'results') return results()
    if (mode === 'loading') return <View testID="spotlight-loading" accessibilityLabel="Searching your archive" accessibilityState={{ busy: true }} accessibilityLiveRegion="polite">
      <Skeleton rows={4} lines={2} />
    </View>
    if (mode === 'error') return <View testID="spotlight-error" role="alert" class="items-center gap-2 px-5 py-8">
      <Icon src={alertIcon} size={22} color={tokenColor('c-red')} />
      <Text class="text-body text-foreground-strong text-center">Search is temporarily unavailable. Try again.</Text>
      <Button label="Try again" variant="soft" testID="spotlight-retry" press={tryAgain} />
    </View>
    return <View testID="spotlight-empty" class="items-center gap-1.5 px-5 py-8">
      <Icon src={searchX} size={22} />
      <Text class="text-body font-medium text-foreground-strong text-center">{`No matches for “${s.term()}”`}</Text>
      {s.searchesMail() && s.mode() === 'keyword'
        ? <View class="flex-row flex-wrap items-center justify-center gap-1">
          <Text class="text-small text-muted-foreground">Keyword search needs the exact words.</Text>
          <View class={focusRing} role="button" focusable testID="spotlight-by-meaning" accessibilityLabel="Search by meaning instead" onPress={() => s.mode.set('semantic')}>
            <Text class="text-small font-medium text-primary">Search by meaning instead</Text>
          </View>
        </View>
        : <Text class="text-small text-muted-foreground text-center">Try fewer words or another category.</Text>}
    </View>
  }

  const phone = () => isPhone()
  return <Dialog open={s.open()} testID="spotlight" accessibilityLabel="Search your archive" onOpen={() => input?.focus()}
    onOpenChange={event => { if (!event.open) close() }} backdropClass={scrim.dialog} backdropStyle={scrim.style}
    class={lookClass(phone()
      ? 'flex-1 self-stretch bg-card overflow-hidden pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]'
      : 'self-center mt-[110px] max-w-[94%] bg-card rounded-dialog border border-border overflow-hidden ' + elevation.floating())}
    style={phone() ? undefined : { width: 720, maxHeight: 700 }}>
    <View class={'flex-row items-center border-b border-border ' + (phone() ? 'gap-1 pl-1 pr-3 h-14' : 'gap-3 px-5 h-14')}>
      {phone() ? <Button icon={arrowLeft} variant="ghost" tone="neutral" accessibilityLabel="Close search" testID="spotlight-back" press={close} /> : null}
      <Icon src={searchIcon} size={20} color={s.term() ? tokenColor('primary') : undefined} />
      <Input ref={ref => input = ref} testID="search" accessibilityLabel="Search your archive" placeholder={placeholders[s.scope()]} value={s.query()} autoFocus
        onFocus={() => typing.set(true)} onBlur={() => typing.set(false)}
        accessibilityActiveDescendant={(s.term() ? refs.get(hits()[s.active()]?.key ?? '') : refs.get('tile-' + s.tile())) ?? null}
        onChange={event => s.query.set(event.value)} class={lookClass("flex-1 h-10 text-heading bg-transparent border-0 text-foreground-strong")} />
      {hasQuery() ? <Button icon={closeIcon} variant="ghost" tone="neutral" size="sm" accessibilityLabel="Clear search" press={() => s.query.set('')} /> : null}
      {phone() ? null : <View class={focusRing + ' rounded-[5px]'} role="button" focusable testID="spotlight-close" accessibilityLabel="Close search" tooltip={tip('Close', undefined, 'escape')} onPress={close}><Kbd keys={keyLabel('escape')} /></View>}
    </View>
    {phone()
      // A phone shows one row of filters: the categories, then the modes when mail is searched.
      ? <Scroll horizontal class="border-b border-border shrink-0"><View class="flex-row items-center gap-1 px-3 py-2">
        <View role="tablist" accessibilityLabel="Search in" class="flex-row items-center gap-1">{scopeTabs()}</View>
        {s.searchesMail() ? <><View class="w-px h-5 bg-border mx-1" />{modeSwitch()}</> : null}
      </View></Scroll>
      : <View class="flex-row items-center gap-2 px-4 py-3 border-b border-border flex-wrap">
        <View role="tablist" accessibilityLabel="Search in" class="flex-row items-center gap-1 flex-wrap">{scopeTabs()}</View>
        <Spacer />
        {s.searchesMail() && several() ? accountPicker() : null}
        {s.searchesMail() ? modeSwitch() : null}
      </View>}
    {phone() && s.searchesMail() && several() ? <View class="px-3 py-2 border-b border-border">{accountPicker()}</View> : null}
    <Scroll testID="spotlight-results" class={phone() ? 'flex-1' : 'shrink'} style={phone() ? undefined : { maxHeight: 440 }}>
      <View class="py-1">{body()}</View>
    </Scroll>
    {warnings().length ? <View class="gap-1 px-5 py-2 border-t border-border">
      {warnings().map(text => <View class="flex-row items-center gap-2"><Icon src={warning} size={13} /><Text class="text-meta text-muted-foreground">{text}</Text></View>)}
    </View> : null}
    {phone() ? null : <View class="flex-row items-center gap-3 px-5 h-11 border-t border-border bg-background-muted">
      <Kbd keys={keyLabel('up')} /><Kbd keys={keyLabel('down')} /><Text class="text-meta text-muted-foreground">navigate</Text>
      <Kbd keys={keyLabel('enter')} /><Text class="text-meta text-muted-foreground">open</Text>
      <Kbd keys={keyLabel('ctrl+tab')} /><Text class="text-meta text-muted-foreground">category</Text>
      <Spacer />
      <Text class="text-meta text-muted-foreground">{footerContext()}</Text>
      <View role="button" focusable testID="spotlight-help" accessibilityLabel="Keyboard shortcuts" onPress={showHelp} class={focusRing + ' flex-row items-center gap-1.5'}>
        <Kbd keys={keyLabel('shift+/')} /><Text class="text-meta text-muted-foreground">shortcuts</Text>
      </View>
    </View>}
  </Dialog>
}
