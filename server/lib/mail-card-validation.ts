import { z } from 'zod'
import type { HighlightDate, HighlightMoney, MailHighlight } from '../../shared/mail-highlight'
import { parseCardTrackingUrl } from './mail-card-tracking'

const unsafeValue =
  /(?:[<>{}]|https?:|www\.|\b[a-z0-9.-]+\.[a-z]{2,}\/\S|[?&](?:token|code|sig|key)=|\b(?:mailto|data|javascript|ftp|cid):|[\p{Cf}\p{Cc}]|\b(?:passcode|password|one[- ]time code|pickup code|verification code|pin code|barcode)\b)/iu
const displayText = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .refine(value => !unsafeValue.test(value))
const text = displayText(160)
const status = displayText(36)
const partIndex = z.int().nonnegative()
const count = z.int().positive().max(100_000)
const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 -]{1,39}$/)
const iso = z.union([z.iso.date(), z.iso.datetime({ local: true, offset: true })])
const zone = z
  .string()
  .max(80)
  .regex(/^[A-Za-z0-9_+/-]+$/)
const date = z.strictObject({ iso, zone: zone.optional() })
const currencies = new Set(Intl.supportedValuesOf('currency'))
const currency = z.string().refine(value => currencies.has(value))
const decimal = z.string().regex(/^-?(?:0|[1-9]\d{0,11})(?:\.\d{1,4})?$/)
const money = z.strictObject({ amount: decimal, currency })

const evidence = {
  source: z.enum(['markup', 'calendar', 'attachments', 'ai']),
  confidence: z.enum(['confirmed-source', 'supported']),
  evidence: z
    .array(z.string().regex(/^(?:jsonld|microdata|ical|parts|line|link):[0-9]{1,6}$/))
    .min(1)
    .max(12),
}
const leg = z
  .strictObject({
    operator: text.optional(),
    serviceNumber: displayText(32).optional(),
    origin: text.optional(),
    destination: text.optional(),
    departure: date,
    arrival: date.optional(),
  })
  .refine(value => value.serviceNumber || (value.origin && value.destination))
const order = z
  .strictObject({
    ...evidence,
    kind: z.literal('order'),
    merchant: text,
    item: text.optional(),
    quantity: count.optional(),
    otherItems: z.int().nonnegative().max(100_000).optional(),
    reference: reference.optional(),
    status: status.optional(),
    total: money.optional(),
  })
  .refine(value => value.item || value.reference)
const shipment = z
  .strictObject({
    ...evidence,
    kind: z.literal('shipment'),
    carrier: text.optional(),
    item: text.optional(),
    status: status.optional(),
    trackingNumber: reference.optional(),
    trackingUrl: z.string().max(256).optional(),
    expectedAt: date.optional(),
    deliveredAt: date.optional(),
  })
  .refine(
    value =>
      !value.trackingUrl ||
      (value.source === 'markup' &&
        value.carrier &&
        value.trackingNumber &&
        parseCardTrackingUrl(value.trackingUrl, value.carrier, value.trackingNumber)),
  )
  .refine(
    value =>
      (value.carrier &&
        (value.item || value.trackingNumber || value.status || value.expectedAt || value.deliveredAt)) ||
      (value.item && value.status),
  )
const bill = z
  .strictObject({
    ...evidence,
    kind: z.literal('bill'),
    issuer: text,
    status: z.enum(['due', 'paid', 'refunded', 'autopay']),
    amount: money.optional(),
    minimum: money.optional(),
    dueAt: date.optional(),
    paidAt: date.optional(),
  })
  .refine(value => value.amount || (value.dueAt && (value.status === 'due' || value.status === 'autopay')))
const event = z.strictObject({
  ...evidence,
  kind: z.literal('event'),
  title: text,
  start: date,
  end: date.optional(),
  location: text.optional(),
  status: status.optional(),
})
const reservation = z.strictObject({
  ...evidence,
  kind: z.literal('reservation'),
  reservationType: z.enum(['restaurant', 'hotel', 'other']),
  name: text,
  start: date,
  end: date.optional(),
  location: text.optional(),
  partySize: count.optional(),
  status: status.optional(),
})
const travel = z.strictObject({
  ...evidence,
  kind: z.literal('travel'),
  travelType: z.enum(['flight', 'train', 'bus']),
  legs: z.array(leg).min(1).max(4),
  status: status.optional(),
})
const documents = z
  .strictObject({
    ...evidence,
    kind: z.literal('documents'),
    files: z
      .array(
        z.strictObject({
          filename: displayText(180),
          type: z
            .string()
            .max(100)
            .regex(/^[a-z0-9+.-]+\/[a-z0-9+.-]+$/),
          size: z.int().nonnegative(),
          partIndex,
        }),
      )
      .min(1)
      .max(3),
    count,
  })
  .refine(
    value =>
      value.count >= value.files.length &&
      new Set(value.files.map(file => file.partIndex)).size === value.files.length,
  )

const highlightSchema = z.discriminatedUnion('kind', [
  order,
  shipment,
  bill,
  event,
  reservation,
  travel,
  documents,
])
export const highlightLayer = z.array(highlightSchema).max(4)

export function validatedHighlight(value: unknown): MailHighlight | undefined {
  return highlightSchema.safeParse(value).data
}

export function cardText(value: unknown, limit = 160) {
  if (typeof value !== 'string') return undefined
  const cleaned = value.normalize('NFC').replace(/\s+/gu, ' ').trim()
  return displayText(limit).safeParse(cleaned).data
}

export function cardDate(value: unknown, timeZone?: unknown): HighlightDate | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value
    .trim()
    .replace(/^(\d{4}-\d{2}-\d{2})t/i, '$1T')
    .replace(/z$/, 'Z')
  const iso = normalized.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
  return date.safeParse({ iso, zone: zone.safeParse(timeZone).data }).data
}

export function cardMoney(value: unknown, unit: unknown): HighlightMoney | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  if (typeof unit !== 'string') return undefined
  const amount = String(value)
    .trim()
    .replace(/^(?:\+|)(-?)0+(?=\d)/, '$1')
  return money.safeParse({ amount, currency: unit.trim().toUpperCase() }).data
}

export function cardCount(value: unknown) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d{1,6}$/.test(value))) return undefined
  return count.safeParse(Number(value)).data
}

export function cardReference(value: unknown) {
  return typeof value === 'string' ? reference.safeParse(value.trim()).data : undefined
}

export function sensitiveCardMail(text: string) {
  return /\b(?:one[- ]time (?:code|password|passcode)|verification code|security (?:code|alert)|reset (?:your )?password|password reset|(?:sign[- ]in|login|pickup) (?:code|passcode)|(?:kodeord|adgangskode|engangskode|afhentningskode|bekræftelseskode))\b/iu.test(
    text,
  )
}

export function completeCardFacts(items: MailHighlight[]) {
  return items.some(item => {
    switch (item.kind) {
      case 'order':
        return !!(item.item && item.total)
      case 'shipment':
        return !!(item.carrier && item.status && (item.expectedAt || item.deliveredAt))
      case 'bill':
        return !!(item.amount && (item.status !== 'due' || item.dueAt))
      case 'event':
        return !!(item.location || item.source === 'calendar')
      case 'reservation':
      case 'travel':
        return true
      case 'documents':
        return false
    }
  })
}
