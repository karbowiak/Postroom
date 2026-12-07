import type { MailHighlight } from '../../shared/mail-highlight'
import { validatedHighlight } from './mail-card-validation'

const sameValue = (first: unknown, second: unknown) =>
  first !== undefined && second !== undefined && JSON.stringify(first) === JSON.stringify(second)

/** Match only when the two encodings provide the same usable entity anchors. */
function sameEntity(first: MailHighlight, second: MailHighlight) {
  switch (first.kind) {
    case 'order':
      return (
        second.kind === 'order' &&
        first.merchant === second.merchant &&
        (sameValue(first.reference, second.reference) || sameValue(first.item, second.item))
      )
    case 'shipment':
      return (
        second.kind === 'shipment' &&
        sameValue(first.carrier, second.carrier) &&
        (sameValue(first.trackingNumber, second.trackingNumber) || sameValue(first.item, second.item))
      )
    case 'event':
      return second.kind === 'event' && first.title === second.title && sameValue(first.start, second.start)
    case 'bill':
      return (
        second.kind === 'bill' &&
        first.issuer === second.issuer &&
        first.status === second.status &&
        (sameValue(first.dueAt, second.dueAt) || sameValue(first.amount, second.amount))
      )
    case 'reservation':
      return (
        second.kind === 'reservation' &&
        first.name === second.name &&
        first.reservationType === second.reservationType &&
        sameValue(first.start, second.start)
      )
    default:
      return false
  }
}

function mergePair(first: MailHighlight, second: MailHighlight) {
  const { kind: _kind, source: _source, confidence: _confidence, evidence, ...fields } = second
  const combined: Record<string, unknown> = { ...first }
  let filled = false
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) continue
    // Drop a disagreement over an optional fact. Required anchors are checked before merging.
    if (combined[field] !== undefined && !sameValue(combined[field], value)) {
      combined[field] = undefined
    } else if (combined[field] === undefined) {
      combined[field] = value
      filled = true
    }
  }
  combined.evidence = [...new Set([...first.evidence, ...evidence])].slice(0, 12)
  if (filled && second.source === 'ai') combined.confidence = 'supported'
  return validatedHighlight(combined) ?? first
}

function score(fact: MailHighlight) {
  if (fact.kind === 'documents') return 0
  const status = 'status' in fact ? fact.status : null
  if (status && /cancel|reschedul|changed|postpon/i.test(status)) return 50
  if (fact.source === 'calendar') return 40
  if (fact.source === 'markup') return 30
  return 20
}

/** Select a single card, filling fields only when each layer has a unique match for the entity. */
export function composeCardHighlight(local: MailHighlight[], ai: MailHighlight[]) {
  const matched = new Set<number>()
  const combined = local.map(fact => {
    const matches = ai.flatMap((candidate, i) => (sameEntity(fact, candidate) ? [i] : []))
    const index = matches[0]
    if (index === undefined || matches.length !== 1) return fact
    const candidate = ai[index]!
    if (local.filter(other => sameEntity(other, candidate)).length !== 1) return fact
    matched.add(index)
    return mergePair(fact, candidate)
  })
  combined.push(...ai.filter((_candidate, index) => !matched.has(index)))
  return combined.sort((a, b) => score(b) - score(a))[0]
}
