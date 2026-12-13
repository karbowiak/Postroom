import { computed, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { ImageAsset } from 'nsh/types'
import type {
  BillHighlight, DocumentsHighlight, EventHighlight, MailHighlight, OrderHighlight, ReservationHighlight, ShipmentHighlight, TravelHighlight,
} from '../../../data/mailHighlight'
import {
  billWhen, bookingStatusLabel, formatMoney, knownHighlightKinds, legWhen, orderStatusLabel,
  dateBlock, eventCancelled, highlightMoment, highlightWhen, sameData,
  shipmentSteps, shipmentWhen,
} from '../../../data/mailHighlight'
import { zonedParts } from '../../../data/time'
import { useWorkspace } from '../../../state/workspace'
import { icon } from '../../../ui/icons'
import { Icon } from '../../../ui/primitives'
import { tokenColor, focusRing } from '../../../ui/theme'
import { DocumentsTile } from './DocumentsHighlight'
import truck from '../../../assets/icons/truck.svg'
import packageCheck from '../../../assets/icons/package-check.svg'
import bagIcon from '../../../assets/icons/shopping-bag.svg'
import receiptIcon from '../../../assets/icons/receipt-text.svg'
import bedIcon from '../../../assets/icons/bed-double.svg'
import utensilsIcon from '../../../assets/icons/utensils.svg'
import ticketIcon from '../../../assets/icons/ticket.svg'
import planeIcon from '../../../assets/icons/plane.svg'
import trainIcon from '../../../assets/icons/train-front.svg'
import busIcon from '../../../assets/icons/bus.svg'
import { lookClass } from '../../../ui/look'
import { tip } from '../../../ui/tooltip'

/** The panel every highlight sits in: a muted inset with a hairline edge, as the reference's. */
const panel = 'rounded-row bg-muted/70 border border-border'

/**
 * The facts a message carries, under its subject: the reference's MailHighlight, one inset per
 * highlight. Rows are recycled, so everything reads through `messageId()` and `highlights()`; an
 * equal list keeps the insets (and their loaded thumbnails) in place. `open` is what pressing the
 * card does, so the insets' own buttons never act differently from the card around them.
 */
export function CardHighlights(props: { messageId: () => number; highlights: () => readonly MailHighlight[]; open: () => void }) {
  const shown = () => props.highlights().filter(highlight => knownHighlightKinds.has(highlight.kind))
  // A refetch that brings equal highlights for the same message keeps the old list, so the tiles stay.
  const current = computed(() => ({ id: props.messageId(), items: shown() }),
    { equals: (before, after) => before.id === after.id && sameData(before.items, after.items) })
  const list = () => current().items
  const id = () => props.messageId()
  return <>{list().length ? <View testID={'highlights-' + id()} class="gap-1.5 pt-1.5 min-w-0">
    {list().map((highlight, index) => {
      const tile = { id, index, open: props.open }
      switch (highlight.kind) {
        case 'event': return <EventTile {...tile} event={() => highlight as EventHighlight} />
        case 'shipment': return <ShipmentTile {...tile} shipment={() => highlight as ShipmentHighlight} />
        case 'documents': return <DocumentsTile {...tile} documents={() => highlight as DocumentsHighlight} />
        case 'order': return <OrderTile {...tile} order={() => highlight as OrderHighlight} />
        case 'bill': return <BillTile {...tile} bill={() => highlight as BillHighlight} />
        case 'reservation': return <ReservationTile {...tile} reservation={() => highlight as ReservationHighlight} />
        case 'travel': return <TravelTile {...tile} travel={() => highlight as TravelHighlight} />
        // A kind added to the contract later shows nothing until it has a tile of its own.
        default: return null
      }
    })}
  </View> : null}</>
}

type TileProps = { id: () => number; index: number; open: () => void }

/** An invitation: a calendar date block, the title, when and where, and Yes / Maybe / No. */
function EventTile(props: TileProps & { event: () => EventHighlight }) {
  const { now } = useWorkspace()
  const event = () => props.event()
  const block = () => dateBlock(event().start)
  const when = () => highlightWhen(event().start, event().end, now())
  const cancelled = () => eventCancelled(event())
  // The contract has no reply route: each answer opens the invitation, whose sender takes the reply.
  const past = () => {
    const end = highlightMoment(event().end ?? event().start)
    const today = zonedParts(now())
    return !end || !today || end.day < `${today.year}-${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`
  }
  return <View testID={`highlight-${props.id()}-${props.index}`} accessibilityLabel={`Event: ${event().title}, ${when()}`}
    class={lookClass(panel + ' flex-row items-stretch gap-2.5 p-1.5 pr-2.5 min-w-0')}>
    <View class="w-12 shrink-0 rounded-[8px] bg-card border border-border overflow-hidden items-center">
      <View class={'self-stretch items-center py-0.5 ' + (cancelled() ? 'bg-muted' : 'bg-c-pink/14')}>
        <Text class={'text-tiny font-bold tracking-[0.06em] ' + (cancelled() ? 'text-muted-foreground' : 'text-c-pink')}>{block()?.month ?? ''}</Text>
      </View>
      <Text class="text-title font-semibold text-foreground-strong tabular-nums leading-tight pt-0.5">{block()?.day ?? '–'}</Text>
      <Text class="text-tiny text-muted-foreground pb-1">{block()?.weekday ?? ''}</Text>
    </View>
    <View class="flex-1 min-w-0 justify-center gap-0.5 py-0.5">
      <Text class={'truncate text-small font-semibold text-foreground-strong ' + (cancelled() ? 'line-through' : '')}>{event().title}</Text>
      <Text class="truncate text-meta text-muted-foreground tabular-nums">
        {cancelled() ? <Text class="font-semibold text-c-red">{'Cancelled · '}</Text> : null}{when()}
      </Text>
      {event().location ? <View class="flex-row items-center gap-1 min-w-0">
        <Icon src={icon.mapPin} size={11} />
        <Text class="flex-1 min-w-0 truncate text-meta text-muted-foreground">{event().location!}</Text>
      </View> : null}
      {cancelled() || past() ? null : <View class="flex-row items-center gap-3 pt-0.5">
        <Text class="text-meta text-muted-foreground">Going?</Text>
        {(['Yes', 'Maybe', 'No'] as const).map(answer => <Text role="link" focusable testID={`rsvp-${props.id()}-${props.index}-${answer.toLowerCase()}`}
          accessibilityLabel={`${answer}: open the invitation to reply`} tooltip={tip('Opens the invitation')} onPress={props.open}
          class={focusRing + ' text-meta font-semibold text-primary hover:underline'}>{answer}</Text>)}
      </View>}
    </View>
  </View>
}

/** A parcel: carrier, the contract's delivery state with its four steps, and the expected day. */
function ShipmentTile(props: TileProps & { shipment: () => ShipmentHighlight }) {
  const { now, toasts } = useWorkspace()
  // The backend reads a labelled, checksum-valid number from the message; it gives no tracking link,
  // so the tile offers the number to copy.
  const copy = () => void toasts.copyText(shipment().trackingNumber!, { title: 'Tracking number copied', description: shipment().trackingNumber!, tone: 'neutral' })
  const shipment = () => props.shipment()
  const delivered = () => shipment().status === 'Delivered'
  const step = () => shipmentSteps.indexOf(shipment().status)
  const tone = () => delivered() ? 'c-green' : 'c-cyan'
  const when = () => shipmentWhen(shipment(), now())
  return <View testID={`highlight-${props.id()}-${props.index}`} accessibilityLabel={`Shipment from ${shipment().carrier}: ${shipment().status}${when() ? ', ' + when() : ''}`}
    class={lookClass(panel + ' flex-row items-center gap-2.5 p-1.5 pr-3 min-w-0')}>
    <View class={`w-10 h-10 shrink-0 rounded-[8px] items-center justify-center bg-${tone()}/14`}>
      <Icon src={delivered() ? packageCheck : truck} size={18} color={tokenColor(tone())} />
    </View>
    <View class="flex-1 min-w-0 gap-0.5">
      <Text class={`truncate text-small font-semibold text-${tone()}`}>{shipment().status}</Text>
      <Text class="truncate text-meta text-muted-foreground tabular-nums">{[shipment().carrier, when()].filter(Boolean).join(' · ')}</Text>
      <View accessibilityLabel={`Step ${step() + 1} of ${shipmentSteps.length}`} class="flex-row gap-1 pt-1 max-w-[240px]">
        {shipmentSteps.map((_, index) => <View class={'flex-1 h-1 rounded-full ' + (index <= step() ? `bg-${tone()}` : 'bg-border')} />)}
      </View>
    </View>
    {shipment().trackingNumber ? <View role="button" focusable testID={`copy-tracking-${props.id()}`} accessibilityLabel={`Copy tracking number ${shipment().trackingNumber}`}
      tooltip={tip(shipment().trackingNumber)} onPress={copy}
      class={lookClass(focusRing + ' shrink-0 flex-row items-center gap-1.5 min-h-8 px-2.5 rounded-control border border-border bg-card hover:bg-hover')}>
      <Icon src={icon.copy} size={13} />
      <Text class="text-meta font-medium text-foreground-strong">Copy number</Text>
    </View> : null}
  </View>
}

/**
 * The layout the order, bill, reservation and travel tiles share: a tinted icon square, a title with
 * an optional status badge, and detail lines.
 */
function FactTile(props: TileProps & {
  icon: ImageAsset; tone: string; title: string; badge?: { label: string; tone: string }; lines: readonly (string | false | null | undefined)[]
  label: string; children?: any; struck?: boolean
}) {
  return <View testID={`highlight-${props.id()}-${props.index}`} accessibilityLabel={props.label}
    class={lookClass(panel + ' flex-row items-start gap-2.5 p-1.5 pr-3 min-w-0')}>
    <View class={`w-10 h-10 shrink-0 rounded-[8px] items-center justify-center bg-${props.tone}/14`}>
      <Icon src={props.icon} size={18} color={tokenColor(props.tone)} />
    </View>
    <View class="flex-1 min-w-0 gap-0.5 py-0.5">
      <View class="flex-row items-center gap-1.5 min-w-0">
        <Text class={'shrink min-w-0 truncate text-small font-semibold text-foreground-strong ' + (props.struck ? 'line-through' : '')}>{props.title}</Text>
        {props.badge ? <View class={`shrink-0 h-[18px] px-1.5 rounded-[5px] justify-center bg-${props.badge.tone}/14`}>
          <Text class={`text-tiny font-semibold text-${props.badge.tone}`}>{props.badge.label}</Text>
        </View> : null}
      </View>
      {props.lines.filter(Boolean).map(line => <Text class="truncate text-meta text-muted-foreground tabular-nums">{line as string}</Text>)}
      {props.children}
    </View>
  </View>
}

const orderTone = (status: OrderHighlight['status']) =>
  status === 'cancelled' || status === 'returned' ? 'c-red' : status === 'delivered' ? 'c-green' : status === 'shipped' ? 'c-cyan' : 'c-orange'

/** An order: the merchant, what was bought (and how many more), the order number and total. */
function OrderTile(props: TileProps & { order: () => OrderHighlight }) {
  const order = () => props.order()
  const item = () => {
    const o = order()
    if (!o.item) return null
    return (o.quantity && o.quantity > 1 ? `${o.quantity} × ` : '') + o.item + (o.otherItems ? ` and ${o.otherItems} more` : '')
  }
  const total = () => order().total ? `Total ${formatMoney(order().total!)}` : null
  return <FactTile {...props} icon={bagIcon} tone={orderTone(order().status)} title={order().merchant}
    badge={order().status ? { label: orderStatusLabel[order().status!], tone: orderTone(order().status) } : undefined}
    label={`Order from ${order().merchant}${order().status ? ', ' + orderStatusLabel[order().status!] : ''}`}
    lines={[item(), [order().reference ? `Order ${order().reference}` : null, total()].filter(Boolean).join(' · ')]} />
}

const billTone = (status: BillHighlight['status']) =>
  status === 'paid' ? 'c-green' : status === 'refunded' ? 'c-blue' : status === 'autopay' ? 'c-purple' : 'c-orange'

/** A bill, as Google Inbox's: from whom, how much, and when it is due or was paid. */
function BillTile(props: TileProps & { bill: () => BillHighlight }) {
  const { now } = useWorkspace()
  const bill = () => props.bill()
  const amount = () => bill().amount ? formatMoney(bill().amount!) : null
  return <FactTile {...props} icon={receiptIcon} tone={billTone(bill().status)} title={`Bill from ${bill().issuer}`}
    badge={{ label: billWhen(bill(), now()), tone: billTone(bill().status) }}
    label={`Bill from ${bill().issuer}${amount() ? ', ' + amount() : ''}, ${billWhen(bill(), now())}`}
    lines={[
      amount() ? `Total ${amount()}` : null,
      bill().minimum ? `Minimum ${formatMoney(bill().minimum!)}` : null,
    ]} />
}

const reservationIcon = { hotel: bedIcon, restaurant: utensilsIcon, other: ticketIcon }
const bookingTone = (status: ReservationHighlight['status']) => status === 'cancelled' ? 'c-red' : status === 'changed' ? 'c-orange' : 'c-green'

/** A reservation: the venue, when, how many people and where. */
function ReservationTile(props: TileProps & { reservation: () => ReservationHighlight }) {
  const { now } = useWorkspace()
  const r = () => props.reservation()
  const status = () => r().status ? bookingStatusLabel[r().status!] : null
  return <FactTile {...props} icon={reservationIcon[r().reservationType]} tone={r().status === 'cancelled' ? 'c-red' : 'c-green'} title={r().name}
    struck={r().status === 'cancelled'} badge={status() && r().status !== 'confirmed' ? { label: status()!, tone: bookingTone(r().status) } : undefined}
    label={`Reservation at ${r().name}, ${highlightWhen(r().start, r().end, now())}${status() ? ', ' + status() : ''}`}
    lines={[highlightWhen(r().start, r().end, now()), r().location]}>
    {r().partySize ? <View class="flex-row items-center gap-1"><Icon src={icon.users} size={11} />
      <Text class="text-meta text-muted-foreground">{`${r().partySize} ${r().partySize === 1 ? 'person' : 'people'}`}</Text></View> : null}
  </FactTile>
}

const travelIcon = { flight: planeIcon, train: trainIcon, bus: busIcon }

/** A trip: each leg as "Copenhagen → Oslo" with its times and service. */
function TravelTile(props: TileProps & { travel: () => TravelHighlight }) {
  const { now } = useWorkspace()
  const t = () => props.travel()
  const first = () => t().legs[0]
  const last = () => t().legs[t().legs.length - 1]
  const status = () => t().status && t().status !== 'confirmed' ? bookingStatusLabel[t().status!] : null
  return <>{first() && last() ? <FactTile {...props} icon={travelIcon[t().travelType]} tone={t().status === 'cancelled' ? 'c-red' : 'c-blue'}
    title={`${first()!.origin} → ${last()!.destination}`} struck={t().status === 'cancelled'}
    badge={status() ? { label: status()!, tone: bookingTone(t().status) } : undefined}
    label={`Trip from ${first()!.origin} to ${last()!.destination}, ${legWhen(first()!, now())}`}
    lines={t().legs.map(leg => [
      t().legs.length > 1 ? `${leg.origin} → ${leg.destination}` : null,
      legWhen(leg, now()),
      [leg.operator, leg.serviceNumber].filter(Boolean).join(' '),
    ].filter(Boolean).join(' · '))} /> : null}</>
}
