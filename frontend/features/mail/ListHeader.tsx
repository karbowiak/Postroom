import { View } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset, ViewRef } from 'nsh/types'
import tagIcon from '../../assets/icons/tag.svg'
import sparkles from '../../assets/icons/sparkles.svg'
import refresh from '../../assets/icons/refresh-cw.svg'
import chevron from '../../assets/icons/chevron-down.svg'
import checkIcon from '../../assets/icons/check.svg'
import { mailTabLabels, mailTabs } from '../../data/mail'
import { useMailTitle } from '../../state/mailNav'
import { useWorkspace } from '../../state/workspace'
import { Button, Menu, noteTrigger } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { Icon, SegmentedControl, Spacer } from '../../ui/primitives'
import { hasRail, isPhone, tokenColor, focusRing } from '../../ui/theme'
import { MailboxStrip } from './MailboxSidebar'
import { formatCount, plural } from '../../data/format'
import { lookClass } from '../../ui/look'
import { tip } from '../../ui/tooltip'

/** A compact icon tool in the title row, the reference's `.mail-tool`. */
function Tool(props: { icon: ImageAsset; label: string; active?: boolean; count?: number; press?: () => void; testID?: string }) {
  let ref: ViewRef | undefined
  return <View ref={r => { ref = r }} role="button" focusable testID={props.testID} accessibilityLabel={props.label} tooltip={tip(props.label)}
    accessibilityState={{ selected: !!props.active }} onPress={() => { noteTrigger(ref); props.press?.() }}
    class={lookClass(focusRing + ' ' + ('flex-row items-center gap-1.5 min-h-8 rounded-control px-2 hover:bg-hover ' + (props.active ? 'bg-active' : '')))}>
    <Icon src={props.icon} size={16} color={props.active ? tokenColor('primary') : undefined} />
    {props.count === undefined ? null : <View class="px-1.5 rounded-[5px] bg-muted"><Text class="text-meta text-muted-foreground tabular-nums">{formatCount(props.count)}</Text></View>}
  </View>
}

/**
 * The message list header, as the running reference draws it: the title with its tools (tag filter,
 * Needs review, selection, refresh), the summary line, then the tabs.
 */
export function ListHeader() {
  const { mail, cards, queries, chrome } = useWorkspace()
  const page = () => mail.list.data()
  const tagId = () => mail.mailbox().tagId
  const activeTag = () => (mail.tags.data() ?? []).find(t => t.id === tagId())
  const title = useMailTitle()
  const summary = () => {
    const cardsLine = cards.active() ? (cards as { summary?: () => string | null }).summary?.() : null
    if (cardsLine) return cardsLine
    const current = page()
    if (!current) return 'Loading…'
    return `${plural(current.total, 'message')}` + (current.unread ? `, ${formatCount(current.unread)} unread` : '')
  }
  const chooseTag = (id: string) => {
    const { tagId: _current, ...scope } = mail.mailbox()
    mail.chooseMailbox(id === 'none' ? scope : { ...scope, kind: scope.kind === 'review' ? 'folder' : scope.kind, tagId: Number(id) })
  }
  const selectable = () => mail.activeRows().length
  const allSelected = () => mail.selected().length > 0 && mail.selected().length === selectable()
  const tools = () => <>
      <Menu label={activeTag() ? `Tag filter: ${activeTag()!.name}` : 'Filter by tag'} testID="tag-filter"
        items={[...(tagId() ? [{ id: 'none', label: 'All messages' }] : []), ...(mail.tags.data() ?? []).map(t => ({ id: String(t.id), label: t.name, checked: t.id === tagId() }))]}
        select={chooseTag}>
        <View class={lookClass('h-8 w-8 items-center justify-center rounded-control hover:bg-hover ' + (activeTag() ? 'bg-active' : ''))}>
          <Icon src={tagIcon} size={16} color={activeTag() ? tokenColor('primary') : undefined} />
        </View>
      </Menu>
      <Tool testID="needs-review" icon={sparkles} label={`Needs review, ${plural(mail.reviewCount.data() ?? 0, 'message')}`} count={mail.reviewCount.data()}
        active={mail.mailbox().kind === 'review'}
        press={() => mail.chooseMailbox(mail.mailbox().kind === 'review' ? { kind: 'folder', folder: 'INBOX' } : { kind: 'review' })} />
  </>
  const select = () => <>
      <View class="flex-row items-center">
        <View role="checkbox" focusable testID="select-all" accessibilityLabel="Select all visible messages"
          accessibilityState={{ checked: allSelected() ? true : mail.selected().length > 0 ? 'mixed' : false }}
          onPress={() => mail.selectAll()} class={lookClass(focusRing + ' w-7 h-8 items-center justify-center rounded-control hover:bg-hover')}>
          <View class={'w-4 h-4 rounded-[5px] border items-center justify-center ' + (mail.selected().length ? 'border-primary bg-primary' : 'border-muted-foreground/60 bg-card')}>
            {/* A check when every visible message is selected, a bar when some are. */}
            {allSelected() ? <Icon src={checkIcon} size={11} color={tokenColor('primary-foreground')} />
              : mail.selected().length ? <View class="w-2 h-0.5 rounded-full bg-primary-foreground" /> : null}
          </View>
        </View>
        <Menu label="Select messages" testID="select-menu" select={kind => mail.selectWhere(kind as Parameters<typeof mail.selectWhere>[0])}
          items={[{ id: 'all', label: 'Select all' }, { id: 'none', label: 'Select none' }, { id: 'invert', label: 'Invert selection' },
            { id: 'unread', label: 'Unread' }, { id: 'read', label: 'Read' }, { id: 'flagged', label: 'Flagged' }, { id: 'attachments', label: 'With attachments' }]}>
          <View class={lookClass("w-5 h-8 items-center justify-center rounded-control hover:bg-hover")}><Icon src={chevron} size={13} /></View>
        </Menu>
      </View>
  </>
  const refreshTool = () => <>
      <Tool testID="refresh" icon={refresh} label="Refresh message list" press={() => void queries.invalidate(['mail'])} />
  </>
  // The phone's single row (the reference below 700pt): tools, the filter chip, refresh and select.
  const phoneRow = () => <View testID="list-header" class="flex-row items-center gap-0.5 h-12 px-1.5 border-b border-border">
    {tools()}
    <Spacer />
    <Menu label={`Show ${mailTabLabels[mail.tab()]} messages`} title="Show messages" testID="list-filter"
      items={mailTabs.map(value => ({ id: value, label: mailTabLabels[value], checked: value === mail.tab() }))} select={value => mail.tab.set(value as typeof mailTabs[number])}>
      <View class={lookClass("flex-row items-center gap-1 h-11 px-2 rounded-control")}>
        <Text class="text-small font-medium text-foreground-strong">{mailTabLabels[mail.tab()]}</Text>
        <Icon src={chevron} size={13} />
      </View>
    </Menu>
    {refreshTool()}
    {select()}
  </View>
  return <>{isPhone() ? <View class={lookClass("overflow-hidden transition-all duration-200 ease-out motion-reduce:transition-none")} style={{ height: chrome.hidden() ? 0 : 48 }}>{phoneRow()}</View> : <View testID="list-header" class="gap-2.5 px-4 pt-4 pb-3 border-b border-border">
    <View class="flex-row items-center gap-0.5">
      <Text class="text-page font-bold text-foreground-strong truncate shrink">{title()}</Text>
      <Spacer />
      {tools()}
      {select()}
      {refreshTool()}
    </View>
    <View class="flex-row items-center gap-2">
      <Text testID="list-summary" class="text-meta text-muted-foreground">{summary()}</Text>
      <Spacer />
      {mail.searching() ? <Button label="Clear search" icon={icon.close} variant="ghost" tone="neutral" size="xs" press={() => mail.search.set('')} testID="clear-search" /> : null}
    </View>
    {hasRail() ? null : <MailboxStrip />}
    <SegmentedControl label="Filter messages" items={mailTabs.map(value => ({ value, label: mailTabLabels[value] }))}
      value={mail.tab()} change={value => mail.tab.set(value)} />
  </View>}</>
}
