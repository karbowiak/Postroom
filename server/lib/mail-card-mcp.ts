import type { MailHighlight } from '../../shared/mail-highlight'
import { mailHighlights } from './mail-card-store'
import { getMail } from './search'
import { privateCardEvidence } from './mail-card-evidence'

const publicText = (value: string | undefined) => (value && !privateCardEvidence(value) ? value : undefined)

function publicFacts(fact: MailHighlight) {
  switch (fact.kind) {
    case 'order':
      return {
        kind: fact.kind,
        merchant: publicText(fact.merchant),
        item: publicText(fact.item),
        quantity: fact.quantity,
        total: fact.total,
        status: publicText(fact.status),
      }
    case 'shipment':
      return {
        kind: fact.kind,
        carrier: publicText(fact.carrier),
        item: publicText(fact.item),
        status: publicText(fact.status),
        expectedAt: fact.expectedAt,
        deliveredAt: fact.deliveredAt,
      }
    case 'bill':
      return {
        kind: fact.kind,
        issuer: publicText(fact.issuer),
        status: fact.status,
        amount: fact.amount,
        dueAt: fact.dueAt,
      }
    case 'event':
      return {
        kind: fact.kind,
        title: publicText(fact.title),
        start: fact.start,
        end: fact.end,
        status: publicText(fact.status),
      }
    case 'reservation':
      return {
        kind: fact.kind,
        reservationType: fact.reservationType,
        name: publicText(fact.name),
        start: fact.start,
        end: fact.end,
        status: publicText(fact.status),
      }
    case 'travel':
      return {
        kind: fact.kind,
        travelType: fact.travelType,
        status: publicText(fact.status),
        legs: fact.legs.map(({ operator, serviceNumber, origin, destination, departure, arrival }) => ({
          operator: publicText(operator),
          serviceNumber: publicText(serviceNumber),
          origin: publicText(origin),
          destination: publicText(destination),
          departure,
          arrival,
        })),
      }
    case 'documents':
      return { kind: fact.kind, count: fact.count }
  }
}

export async function getMailWithHighlights(
  id: number,
  offset: number,
  length: number,
  includeHighlights?: boolean,
) {
  const mail = await getMail(id, offset, length)
  if (!includeHighlights) return mail
  const fact = (await mailHighlights([id])).get(id)
  return {
    ...mail,
    highlight: fact
      ? {
          untrusted: true as const,
          source: fact.source,
          confidence: fact.confidence,
          messageDate: mail.date,
          facts: publicFacts(fact),
        }
      : null,
  }
}
