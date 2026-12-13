// The open message's conversation in the reader, as Apple Mail and Outlook keep it: the messages
// around the open one as one-line rows that open on a press, and a map of the reader on its right
// edge, as an editor's minimap: a block per message in its sender's colour, sized by how much of the
// reader it takes, the open message marked, where quoted history starts, and the part on screen.
import { signal, View } from 'nsh'
import type { Schemas } from '../../api/client'
import { mailHeaderDate, mailListDate } from '../../data/mail'
import { initials } from '../../data/people'
import { useWorkspace } from '../../state/workspace'
import { icon } from '../../ui/icons'
import { lookClass } from '../../ui/look'
import { Avatar, Icon } from '../../ui/primitives'
import { Text } from '../../ui/text'
import { focusRing, personHue } from '../../ui/theme'
import { tip } from '../../ui/tooltip'

export type ConversationMessage = Schemas['ConversationMessage']

export const senderName = (message: Pick<ConversationMessage, 'fromName' | 'fromAddress'>) =>
  message.fromName.trim() || message.fromAddress || 'Unknown sender'

/** A message of the conversation around the open one: who wrote it, its first line and when. Pressing it opens it. */
export function ConversationRow(props: { message: ConversationMessage; place?: (y: number, height: number) => void }) {
  const { mail, now } = useWorkspace()
  const m = () => props.message
  return <View role="button" focusable testID={'conversation-' + m().id}
    accessibilityLabel={`${senderName(m())}, ${mailListDate(m().date, now())}: ${m().snippet || m().subject}`}
    onPress={() => mail.open(m().id, m().placementId)}
    onLayout={event => props.place?.(event.bounds.origin.y, event.bounds.size.height)}
    class={lookClass(focusRing + ' flex-row items-center gap-3 px-6 py-2.5 border-b border-border hover:bg-hover')}>
    <Icon src={icon.chevronRight} size={13} />
    <Avatar name={senderName(m())} size={26} />
    <Text class={'shrink-0 max-w-[32%] truncate text-small text-foreground-strong ' + (m().unread ? 'font-bold' : 'font-semibold')}>{senderName(m())}</Text>
    <Text class="flex-1 min-w-0 truncate text-small text-muted-foreground">{m().snippet || m().subject}</Text>
    {m().role === 'sent' ? <Text class="text-meta text-muted-foreground">Sent</Text> : null}
    <Text class="text-meta text-muted-foreground tabular-nums">{mailListDate(m().date, now())}</Text>
  </View>
}

/** A row standing in for the earlier messages the reader leaves folded. */
export function EarlierMessages(props: { count: number; show: () => void }) {
  const label = () => `${props.count} earlier ${props.count === 1 ? 'message' : 'messages'}`
  return <View role="button" focusable testID="conversation-earlier" accessibilityLabel={`Show ${label()}`} onPress={props.show}
    class={lookClass(focusRing + ' flex-row items-center gap-3 px-6 py-2 border-b border-border hover:bg-hover')}>
    <Icon src={icon.up} size={13} />
    <Text class="text-small text-muted-foreground">{label()}</Text>
  </View>
}

/** A part of the reader the map draws, where the reader lays it out (points from the content's top). */
export interface MapSection {
  key: string
  name: string
  y: number
  height: number
  /** The open message. */
  current: boolean
  message: ConversationMessage | null
}

// Widths of the text lines a block draws, so a block reads as a page of text.
const LINES = [78, 62, 88, 54, 70, 84, 46]

function MapBlock(props: { section: MapSection; scale: () => number; jump: (y: number) => void }) {
  const s = () => props.section
  const top = () => s().y * props.scale()
  const height = () => Math.max(4, s().height * props.scale())
  const hue = () => personHue(s().name)
  const label = () => {
    const message = s().message
    const when = message?.date ? ' · ' + mailHeaderDate(message.date) : ''
    return `${s().name}${when}${message?.snippet ? '\n' + message.snippet : ''}`
  }
  const lines = () => Math.max(0, Math.min(160, Math.floor((height() - 18) / 7)))
  return <View testID={'map-' + s().key} tooltip={tip(label(), 'left')} accessibilityLabel={label()}
    onPress={event => props.jump(top() + event.position.y)}
    class={lookClass(`absolute left-1.5 right-1.5 rounded-[5px] overflow-hidden bg-c-${hue()}/${s().current ? 30 : 15} `
      + (s().current ? 'border-l-2 border-primary' : ''))}
    style={{ top: top(), height: height() }}>
    {height() >= 16 ? <Text class={`px-1 pt-0.5 text-tiny font-bold text-c-${hue()}`}>{initials(s().name)}</Text> : null}
    {Array.from({ length: lines() }, (_, index) => <View class={`h-[2px] mx-1 mt-[5px] rounded-full bg-c-${hue()}/35`}
      style={{ width: `${LINES[index % LINES.length]}%` }} />)}
  </View>
}

/** A button at an end of the map, scrolling the reader to its top or its bottom; off once there. */
function MapEnd(props: { end: 'top' | 'bottom'; there: () => boolean; press: () => void }) {
  const label = `Scroll to the ${props.end}`
  return <View role="button" focusable={!props.there()} testID={'map-' + props.end} accessibilityLabel={label} tooltip={tip(label, 'left')}
    accessibilityState={{ disabled: props.there() }} disabled={props.there()} onPress={props.press}
    class={lookClass(focusRing + ' h-8 shrink-0 items-center justify-center border-border hover:bg-hover '
      + (props.end === 'top' ? 'border-b' : 'border-t') + (props.there() ? ' opacity-40' : ''))}>
    <Icon src={props.end === 'top' ? icon.up : icon.down} size={15} />
  </View>
}

/**
 * The reader's map. It scales the reader's whole content to its height: each section a block, each
 * quote start a mark, the viewport a box. Pressing scrolls there; dragging the box scrolls with it.
 * A button at each end scrolls to the top or the bottom.
 */
export function ConversationMap(props: {
  sections: () => MapSection[]
  /** Points of the reader's content, of its viewport, and how far it is scrolled. */
  content: () => number
  viewport: () => number
  offset: () => number
  /** Where quoted history starts, in points from the content's top. */
  quotes: () => number[]
  scrollTo: (y: number, animated?: boolean) => void
}) {
  const rail = signal(0)
  const scale = () => rail() > 0 ? rail() / Math.max(props.content(), props.viewport(), 1) : 0
  const room = () => Math.max(0, props.content() - props.viewport())
  const clamp = (y: number) => Math.max(0, Math.min(room(), y))
  // A press centres the viewport on the point pressed.
  const jump = (y: number) => { if (scale() > 0) props.scrollTo(clamp(y / scale() - props.viewport() / 2)) }
  // The box follows the pointer: responder moves carry no gesture state, so the drag keeps its start.
  let drag: { pageY: number; offset: number } | null = null
  return <View testID="conversation-map" class="w-14 shrink-0 border-l border-border">
    <MapEnd end="top" there={() => props.offset() <= 0} press={() => props.scrollTo(0, true)} />
    <View accessibilityLabel="Conversation map" class="flex-1 relative overflow-hidden"
      onLayout={event => rail.set(event.bounds.size.height)} onPress={event => jump(event.position.y)}>
      {props.sections().map(section => <MapBlock section={section} scale={scale} jump={jump} />)}
      {props.quotes().map(top => <View testID="map-quote" class="absolute left-2.5 right-2.5 h-[2px] rounded-full bg-c-cyan"
        style={{ top: top * scale(), pointerEvents: 'none' }} />)}
      <View testID="conversation-viewport" class={lookClass('absolute left-0.5 right-0.5 rounded-[6px] border border-foreground/40 bg-foreground/10')}
        style={{ top: props.offset() * scale(), height: Math.max(12, props.viewport() * scale()) }}
        onStartShouldSetResponder={() => true}
        onResponderGrant={event => { drag = { pageY: event.pageY, offset: props.offset() } }}
        onResponderMove={event => { if (drag && scale() > 0) props.scrollTo(clamp(drag.offset + (event.pageY - drag.pageY) / scale())) }}
        onResponderRelease={() => { drag = null }}
        onResponderTerminate={() => { drag = null }} />
    </View>
    <MapEnd end="bottom" there={() => props.offset() >= room() - 1} press={() => props.scrollTo(room(), true)} />
  </View>
}
