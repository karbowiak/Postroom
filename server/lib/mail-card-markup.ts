import { parseDocument } from 'htmlparser2'
import type { MailHighlight } from '../../shared/mail-highlight'
import { parseCardTrackingUrl } from './mail-card-tracking'
import {
  cardCount,
  cardDate,
  cardMoney,
  cardReference,
  cardText,
  validatedHighlight,
} from './mail-card-validation'

export const cardHtmlBytes = 512 * 1024
type RecordValue = Record<string, unknown>
type Node = ReturnType<typeof parseDocument>['children'][number]
type Element = Extract<Node, { attribs: Record<string, string> }>
type Lookup = (value: unknown) => RecordValue
const empty: RecordValue = Object.freeze({})
const own = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : empty
const many = (value: unknown): unknown[] => (Array.isArray(value) ? value : value == null ? [] : [value])
const schemaUrl = /^https?:\/\/schema\.org\//i
const typeName = (value: unknown) => (typeof value === 'string' ? value.replace(schemaUrl, '') : '')
const typeNames = (node: RecordValue) => many(node['@type']).map(typeName)
const statusName = (value: unknown, prefix: string) => {
  const name = typeName(own(value)['@id'] ?? value)
  return cardText(name.replace(new RegExp(`^${prefix}`), '').replace(/([a-z])([A-Z])/g, '$1 $2'), 36)
}

function structuredLocation(value: unknown, lookup: Lookup): string | undefined {
  const place = lookup(value)
  const address = lookup(place.address ?? value)
  const parts = [place.name, address.streetAddress, address.addressLocality, address.postalCode]
    .map(part => cardText(part))
    .filter(Boolean)
  return cardText([...new Set(parts)].join(', ')) ?? cardText(value)
}

function orderFacts(node: RecordValue, lookup: Lookup) {
  const items = many(node.acceptedOffer ?? node.orderedItem)
  const first = lookup(items[0])
  const item = lookup(first.itemOffered ?? first.orderedItem ?? first)
  const price = lookup(node.priceSpecification ?? node.totalPrice)
  return {
    kind: 'order',
    merchant: cardText(lookup(node.merchant ?? node.seller).name ?? node.merchant),
    item: cardText(item.name ?? first.itemOffered ?? (typeof items[0] === 'string' ? items[0] : undefined)),
    quantity: cardCount(
      first.eligibleQuantity ?? first.orderQuantity ?? lookup(first.eligibleQuantity).value,
    ),
    otherItems: items.length > 1 ? items.length - 1 : undefined,
    reference: cardReference(node.orderNumber),
    status: statusName(node.orderStatus, 'Order'),
    total: cardMoney(
      price.price ?? price.value ?? node.price,
      price.priceCurrency ?? price.currency ?? node.priceCurrency,
    ),
  }
}

function shipmentFacts(node: RecordValue, lookup: Lookup) {
  const delivery = lookup(many(node.deliveryStatus)[0])
  const carrier = cardText(lookup(node.provider ?? node.carrier).name ?? node.provider ?? node.carrier)
  const trackingNumber = cardReference(node.trackingNumber)
  const tracking = parseCardTrackingUrl(node.trackingUrl, carrier, trackingNumber)
  return {
    kind: 'shipment',
    carrier,
    item: cardText(lookup(many(node.itemShipped)[0]).name ?? many(node.itemShipped)[0]),
    status: statusName(delivery.eventStatus ?? delivery.name ?? node.deliveryStatus, 'Delivery'),
    trackingNumber,
    expectedAt: cardDate(node.expectedArrivalUntil ?? node.expectedArrivalFrom),
    deliveredAt: cardDate(node.actualArrivalDate),
    ...tracking,
  }
}

function billFacts(node: RecordValue, lookup: Lookup) {
  const total = lookup(node.totalPaymentDue)
  const minimum = lookup(node.minimumPaymentDue)
  const dueAt = cardDate(node.paymentDueDate ?? node.paymentDue)
  const paymentStatus = typeName(own(node.paymentStatus)['@id'] ?? node.paymentStatus).toLowerCase()
  const status =
    {
      paymentcomplete: 'paid',
      paid: 'paid',
      refunded: 'refunded',
      paymentautomaticallyapplied: 'autopay',
      paymentdue: 'due',
      paymentpastdue: 'due',
      paymentdeclined: 'due',
    }[paymentStatus] ?? (dueAt || node.totalPaymentDue !== undefined ? 'due' : undefined)
  return {
    kind: 'bill',
    status,
    dueAt,
    issuer: cardText(lookup(node.provider ?? node.broker).name ?? node.provider),
    amount: cardMoney(
      total.value ?? total.price ?? node.totalPaymentDue,
      total.currency ?? total.priceCurrency ?? node.priceCurrency,
    ),
    minimum: cardMoney(
      minimum.value ?? minimum.price ?? node.minimumPaymentDue,
      minimum.currency ?? minimum.priceCurrency ?? node.priceCurrency,
    ),
    paidAt: cardDate(node.paymentDate),
  }
}

function eventFacts(node: RecordValue, lookup: Lookup, status?: string) {
  return {
    kind: 'event',
    title: cardText(node.name),
    start: cardDate(node.startDate),
    end: cardDate(node.endDate),
    location: structuredLocation(node.location, lookup),
    status: status ?? statusName(node.eventStatus, 'Event'),
  }
}

function reservationFacts(node: RecordValue, lookup: Lookup, reservationType: 'hotel' | 'restaurant') {
  const place = lookup(node.reservationFor)
  return {
    kind: 'reservation',
    reservationType,
    name: cardText(place.name ?? node.name),
    start: cardDate(node.checkinTime ?? node.checkinDate ?? node.startTime),
    end: cardDate(node.checkoutTime ?? node.checkoutDate ?? node.endTime),
    location: structuredLocation(place.address ?? place.location, lookup),
    partySize: cardCount(node.partySize ?? lookup(node.partySize).value),
    status: statusName(node.reservationStatus, 'Reservation'),
  }
}

function travelFacts(node: RecordValue, lookup: Lookup, travelType: 'flight' | 'train' | 'bus') {
  const legs = many(node.reservationFor)
    .slice(0, 4)
    .map(value => travelLeg(lookup(value), lookup))
  return { kind: 'travel', travelType, legs, status: statusName(node.reservationStatus, 'Reservation') }
}

function travelLeg(part: RecordValue, lookup: Lookup) {
  const origin = lookup(part.departureAirport ?? part.departureStation ?? part.departureBusStop)
  const destination = lookup(part.arrivalAirport ?? part.arrivalStation ?? part.arrivalBusStop)
  return {
    operator: cardText(lookup(part.airline ?? part.provider).name),
    serviceNumber: cardText(part.flightNumber ?? part.trainNumber ?? part.busNumber, 32),
    origin: cardText(origin.iataCode ?? origin.name),
    destination: cardText(destination.iataCode ?? destination.name),
    departure: cardDate(part.departureTime),
    arrival: cardDate(part.arrivalTime),
  }
}

function entityFacts(node: RecordValue, lookup: Lookup, type: string) {
  switch (type) {
    case 'Order':
      return orderFacts(node, lookup)
    case 'ParcelDelivery':
      return shipmentFacts(node, lookup)
    case 'Invoice':
      return billFacts(node, lookup)
    case 'Event':
      return eventFacts(node, lookup)
    case 'EventReservation':
      return eventFacts(
        lookup(node.reservationFor),
        lookup,
        statusName(node.reservationStatus, 'Reservation'),
      )
    case 'LodgingReservation':
      return reservationFacts(node, lookup, 'hotel')
    case 'FoodEstablishmentReservation':
      return reservationFacts(node, lookup, 'restaurant')
    case 'FlightReservation':
      return travelFacts(node, lookup, 'flight')
    case 'TrainReservation':
      return travelFacts(node, lookup, 'train')
    case 'BusReservation':
      return travelFacts(node, lookup, 'bus')
    default:
      return undefined
  }
}

const collect = (nodes: RecordValue[], lookup: Lookup, encoding: 'jsonld' | 'microdata', offset: number) =>
  nodes.flatMap((node, index) =>
    typeNames(node).flatMap(type => {
      const fields = entityFacts(node, lookup, type)
      const result =
        fields &&
        validatedHighlight({
          ...fields,
          source: 'markup',
          confidence: 'confirmed-source',
          evidence: [`${encoding}:${offset + index}`],
        })
      return result ? [result] : []
    }),
  )

function schemaContext(value: unknown) {
  const known = (item: unknown) => typeof item === 'string' && /^https?:\/\/schema\.org\/?$/i.test(item)
  return Array.isArray(value) ? !!value.length && value.length <= 8 && value.every(known) : known(value)
}

function graphNodes(root: unknown) {
  const nodes: RecordValue[] = []
  let budget = 256
  function visit(value: unknown, depth: number, schema: boolean) {
    if (--budget < 0 || depth > 12 || !value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value.slice(0, budget)) visit(item, depth + 1, schema)
      return
    }
    const node = own(value)
    const context = node['@context']
    if (context !== undefined && !schemaContext(context)) return
    const allowed =
      schema ||
      schemaContext(context) ||
      many(node['@type']).some(type => typeof type === 'string' && schemaUrl.test(type))
    if (allowed) nodes.push(node)
    for (const [key, nested] of Object.entries(node)) {
      if (key !== '@context') visit(nested, depth + 1, allowed)
    }
  }
  visit(root, 0, false)
  return nodes
}

function jsonEntities(body: string, offset: number) {
  if (Buffer.byteLength(body) > 64 * 1024) return []
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return []
  }
  const nodes = graphNodes(value)
  const ids = new Map(
    nodes
      .filter(node => typeof node['@id'] === 'string' && Object.keys(node).length > 1)
      .map(node => [node['@id'], node]),
  )
  const lookup = (input: unknown) => {
    const node = own(input)
    return Object.keys(node).length <= 1 ? (ids.get(node['@id'] ?? input) ?? node) : node
  }
  return collect(nodes, lookup, 'jsonld', offset)
}

function properties(node: Element) {
  return (node.attribs.itemprop || '').split(/\s+/).filter(name => /^[a-z][A-Za-z0-9]{0,40}$/.test(name))
}

function microdataValue(node: Element) {
  const attrs = node.attribs
  const attribute = {
    meta: attrs.content,
    time: attrs.datetime,
    data: attrs.value,
    meter: attrs.value,
    a: attrs.href,
    link: attrs.href,
    img: attrs.src,
  }[node.name]
  return (
    attribute ??
    node.children
      .filter(child => child.type === 'text')
      .map(child => child.data)
      .join(' ')
  )
}

function microdataNodes(elements: Element[]) {
  const identified = new Map(elements.filter(node => node.attribs.id).map(node => [node.attribs.id, node]))
  const scopes = new Map<Element, RecordValue>()
  let budget = 4096
  function scope(node: Element, depth: number) {
    if (scopes.has(node)) return scopes.get(node)
    if (depth > 12 || budget <= 0 || scopes.size >= 256) return
    const types = (node.attribs.itemtype || '').split(/\s+/).filter(type => schemaUrl.test(type))
    if (!types.length) return
    const result: RecordValue = Object.create(null)
    result['@type'] = types
    scopes.set(node, result)
    const visited = new Set<Element>([node])
    const refs = (node.attribs.itemref || '')
      .split(/\s+/)
      .slice(0, 8)
      .map(id => identified.get(id))
    const stack = [...node.children, ...refs.filter(ref => ref !== undefined)].reverse()
    while (stack.length && --budget >= 0) {
      const current = stack.pop()!
      if (!('attribs' in current) || visited.has(current)) continue
      visited.add(current)
      const nested = 'itemscope' in current.attribs
      const value = nested ? scope(current, depth + 1) : microdataValue(current)
      if (value) for (const prop of properties(current)) putProperty(result, prop, value)
      if (!nested) for (let i = current.children.length - 1; i >= 0; i--) stack.push(current.children[i]!)
    }
    return result
  }
  for (const node of elements) if ('itemscope' in node.attribs) scope(node, 0)
  return [...scopes.values()]
}

function putProperty(target: RecordValue, prop: string, value: unknown) {
  const old = target[prop]
  target[prop] = old === undefined ? value : [...many(old), value]
}

function elementsWithin(root: Node[]) {
  const stack = [...root].reverse()
  const elements: Element[] = []
  for (let scanned = 0; scanned < 12_000 && stack.length; scanned++) {
    const node = stack.pop()!
    if (!('attribs' in node)) continue
    elements.push(node)
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!)
  }
  return elements
}

function addTrackingLinks(facts: MailHighlight[], elements: Element[]) {
  const links = elements
    .filter(node => node.name === 'a' && node.attribs.href)
    .slice(0, 40)
    .map((node, slot) => ({ node, slot }))
    .filter(({ node }) =>
      /\b(?:track (?:your |this )?(?:parcel|package|shipment|delivery)|spor (?:din |denne )?(?:pakke|forsendelse))\b/i.test(
        linkText(node),
      ),
    )
  const shipments = facts.filter(fact => fact.kind === 'shipment')
  if (!shipments.length) {
    const sources = uniqueTrackingLinks(links)
    const source = sources.length === 1 ? sources[0] : undefined
    const result =
      source &&
      validatedHighlight({ kind: 'shipment', source: 'markup', confidence: 'confirmed-source', ...source })
    return result ? [...facts, result] : facts
  }
  return facts.map(fact => {
    if (fact.kind !== 'shipment' || !fact.trackingNumber || !fact.carrier || fact.trackingUrl) return fact
    const sources = uniqueTrackingLinks(links, fact.carrier, fact.trackingNumber)
    const source = sources.length === 1 ? sources[0] : undefined
    const result =
      source && validatedHighlight({ ...fact, ...source, evidence: [...fact.evidence, ...source.evidence] })
    return result || fact
  })
}

function linkText(node: Element) {
  const children = node.children.slice(0, 16)
  const contents = children.flatMap(child => ('attribs' in child ? child.children.slice(0, 8) : [child]))
  return contents
    .filter(child => child.type === 'text')
    .map(child => child.data)
    .join(' ')
    .slice(0, 160)
}

function uniqueTrackingLinks(
  links: { node: Element; slot: number }[],
  carrier?: string,
  trackingNumber?: string,
) {
  const unique = new Map<
    string,
    NonNullable<ReturnType<typeof parseCardTrackingUrl>> & { evidence: string[] }
  >()
  for (const { node, slot } of links) {
    const link = parseCardTrackingUrl(node.attribs.href, carrier, trackingNumber)
    if (link) unique.set(link.trackingUrl, { ...link, evidence: [`link:${slot}`] })
  }
  return [...unique.values()]
}

export function extractMarkupHighlights(html: string): MailHighlight[] {
  const window = Buffer.from(html).subarray(0, cardHtmlBytes).toString('utf8')
  const document = parseDocument(window, { withEndIndices: true })
  const elements = elementsWithin(document.children)
  const scripts = elements.filter(
    node => node.name === 'script' && node.attribs.type?.trim().toLowerCase() === 'application/ld+json',
  )
  const json = scripts.slice(0, 8).flatMap((node, index) => {
    const end = node.endIndex
    if (end === null || !/<\/script\s*>$/i.test(window.slice(Math.max(0, end - 20), end + 1))) return []
    return jsonEntities(microdataValue(node), index * 256)
  })
  return addTrackingLinks([...json, ...collect(microdataNodes(elements), own, 'microdata', 0)], elements)
}
