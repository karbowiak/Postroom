import { computed, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { InboxBundle, InboxDay } from '../../../data/mailCards'
import { bundleCountDescription, bundleCountLabel, cardTime, countLabel } from '../../../data/mailCards'
import { mailSender } from '../../../data/mail'
import { useWorkspace } from '../../../state/workspace'
import { Button, Menu } from '../../../ui/controls'
import { icon } from '../../../ui/icons'
import { Icon } from '../../../ui/primitives'
import { isPhone, tagTone, tokenColor, focusRing } from '../../../ui/theme'
import { rowActions } from '../../../ui/actions'
import ellipsis from '../../../assets/icons/ellipsis.svg'
import flag from '../../../assets/icons/flag.svg'
import chevronsDown from '../../../assets/icons/chevrons-down.svg'
import chevronsUp from '../../../assets/icons/chevrons-down-up.svg'
import tagIconSvg from '../../../assets/icons/tag.svg'
import archiveIcon from '../../../assets/icons/archive.svg'
import { MessageCard } from './MessageCard'
import { rowTouch, SwipeRow } from '../swipe'
import { tagIcon } from './parts'
import { CardHighlights } from './Highlight'
import { rowHighlights } from '../../../data/mailHighlight'
import { formatCount } from '../../../data/format'
import { compact, lookClass } from '../../../ui/look'

/**
 * One winning tag with several messages on one day, the reference's InboxBundleRow. The header
 * expands the members in place; only the menu navigates or archives.
 */
export function BundleCard(props: { bundle: () => InboxBundle; day: () => InboxDay }) {
  const { mail, cards } = useWorkspace()
  const bundle = () => props.bundle()
  const day = () => props.day().day
  const expansion = () => cards.expansion(day(), bundle().tag.id)
  // Only open and closed matter here: loading members does not rebuild the header.
  const expanded = computed(() => !!expansion())
  const tone = () => tagTone(bundle().tag.color)
  const name = () => bundle().tag.name
  const toggle = () => void cards.toggle(day(), bundle().tag.id)
  const menu = () => [
    { id: 'toggle', label: expanded() ? 'Collapse' : 'Expand', icon: expanded() ? chevronsUp : chevronsDown },
    { id: 'view', label: 'View all with this tag', icon: tagIconSvg, tone: tone() },
    { id: 'archive', label: `Archive ${countLabel(bundle().total, 'message')}…`, icon: archiveIcon, tone: 'c-blue' },
  ]
  const { Wrap, openSheet } = rowActions(() => ({ title: name(), subtitle: bundleCountDescription(bundle()), groups: [menu()], select: choose, testID: `bundle-actions-${day()}-${bundle().tag.id}` }))
  function choose(id: string) {
    if (id === 'toggle') toggle()
    else if (id === 'view') mail.chooseMailbox({ ...mail.mailbox(), tagId: bundle().tag.id })
    else void cards.triage.archiveBundle(props.day(), bundle())
  }
  // A swipe on the header neither toggles the bundle nor opens its sheet.
  const touch = rowTouch()
  return <View testID={`bundle-card-${day()}-${bundle().tag.id}`}>
    {/* On a phone a left swipe on the bundle opens its Archive review, as its menu does. */}
    <SwipeRow id={() => -bundle().tag.id} rowKey={() => `${day()}-${bundle().tag.id}`} archiveLabel={() => `Archive ${formatCount(bundle().total)}…`}
      act={() => void cards.triage.archiveBundle(props.day(), bundle())} touch={touch} class={lookClass("rounded-t-card")}><Wrap><View class="flex-row items-center gap-1 pt-1 pr-1 pl-1.5">
      <View role="button" focusable testID={`bundle-toggle-${day()}-${bundle().tag.id}`} onLongPress={isPhone() ? touch.longPress(openSheet) : undefined}
        accessibilityLabel={`${name()}, ${bundleCountDescription(bundle())}. ${expanded() ? 'Collapse' : 'Expand'} bundle`}
        accessibilityState={{ expanded: expanded() }}
        accessibilityActions={[{ name: 'archive', label: `Archive ${countLabel(bundle().total, 'message')}…` }]}
        onAccessibilityAction={event => { if (event.actionName === 'archive') void cards.triage.archiveBundle(props.day(), bundle()) }}
        onPress={touch.press(toggle)}
        class={lookClass(focusRing + ' flex-1 min-w-0 flex-row items-center gap-2 px-1 rounded-row hover:bg-hover ' + (compact() ? 'min-h-8' : 'min-h-10'))}>
        <View class={`w-7 h-7 rounded-[8px] items-center justify-center bg-${tone()}/14`}>
          <Icon src={tagIcon(name())} size={15} color={tokenColor(tone())} />
        </View>
        <Text class="shrink min-w-0 truncate text-body font-semibold text-foreground-strong">{name()}</Text>
        <View class={'shrink-0 min-h-5 px-2 rounded-full justify-center ' + (bundle().unread ? `bg-${tone()}/14` : 'bg-muted')}>
          <Text class={'text-meta tabular-nums ' + (bundle().unread ? `text-${tone()}` : 'text-muted-foreground')}>{bundleCountLabel(bundle())}</Text>
        </View>
        {bundle().starred ? <Icon src={flag} size={13} color={tokenColor('c-yellow')} /> : null}
        <View class="flex-1" />
        <Text class="shrink-0 text-meta text-muted-foreground tabular-nums">{cardTime(bundle().newest.date)}</Text>
        <Icon src={expanded() ? icon.up : icon.down} size={16} />
      </View>
      <Menu label={`${name()} bundle actions`} title={name()} testID={`bundle-menu-${day()}-${bundle().tag.id}`} items={menu()} select={choose}>
        <View class={lookClass("w-7 h-7 items-center justify-center rounded-control hover:bg-hover")}><Icon src={ellipsis} size={15} /></View>
      </Menu>
    </View></Wrap></SwipeRow>
    {expanded() ? <BundleMembers bundle={props.bundle} day={props.day} /> : <View class="mx-2.5 mt-1 mb-2.5">
      <View role="button" focusable accessibilityLabel={`Expand ${name()}`} accessibilityState={{ expanded: false }} onPress={toggle}
        class={lookClass(focusRing + ' flex-row items-center gap-2 px-2.5 py-1.5 rounded-row bg-muted/70 border border-border hover:bg-hover')}>
        <Text class="shrink-0 max-w-[50%] truncate text-small font-semibold text-foreground-strong">{mailSender(bundle().newest.sender, bundle().newest.senderName).name}</Text>
        <Text class="flex-1 min-w-0 truncate text-small text-muted-foreground">{bundle().newest.subject || '(No subject)'}</Text>
      </View>
      {/* A closed bundle shows its newest member's highlights, as the reference does. */}
      <CardHighlights messageId={() => bundle().newest.id} highlights={() => rowHighlights(bundle().newest)} open={() => mail.open(bundle().newest.id, bundle().newest.placementId)} />
    </View>}
  </View>
}

/** The open bundle's members, loaded in pages of the members route. */
function BundleMembers(props: { bundle: () => InboxBundle; day: () => InboxDay }) {
  const { cards } = useWorkspace()
  const expansion = () => cards.expansion(props.day().day, props.bundle().tag.id)
  return <View accessibilityLabel={`${props.bundle().tag.name} messages`} class="px-1 pt-1 pb-1.5 gap-0.5">
    {(expansion()?.messages ?? []).map(member => <MessageCard message={() => member} member bundleTagId={props.bundle().tag.id} />)}
    {expansion()?.loading && !expansion()!.messages.length ? <View class="gap-1.5 px-1.5 py-1">
      {Array.from({ length: Math.min(props.bundle().total, 3) }, () => <View class={lookClass("h-12 rounded-row bg-muted animate-pulse motion-reduce:animate-none")} />)}
    </View> : null}
    {expansion()?.error ? <Text class="mx-1.5 rounded-row bg-c-red/10 px-3 py-2 text-small text-c-red">{expansion()!.error}</Text> : null}
    {expansion()?.nextCursor ? <View class="items-start pl-5">
      <Button label={`Show more ${props.bundle().tag.name}`} icon={chevronsDown} variant="ghost" tone="neutral" size="sm"
        loading={expansion()!.loading} press={() => void cards.moreMembers(props.day().day, props.bundle().tag.id)} />
    </View> : null}
  </View>
}
