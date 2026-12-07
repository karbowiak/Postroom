/** ISO 8601 date, local wall time, or offset-bearing date-time. */
export interface HighlightDate {
  iso: string
  zone?: string
}

export interface HighlightMoney {
  amount: string
  currency: string
}

export interface MailCardPhoto {
  id: string
  index: number
  filename: string
  contentType: string
  size: number
}

export interface MailCardPhotos {
  items: MailCardPhoto[]
  more: number
}

interface HighlightEvidence {
  source: 'markup' | 'calendar' | 'attachments' | 'ai'
  confidence: 'confirmed-source' | 'supported'
  evidence: string[]
  /** Private attachment derivatives projected only onto inbox cards. */
  photos?: MailCardPhotos
}

/** A transaction with a merchant and an item or order reference. */
export interface OrderHighlight extends HighlightEvidence {
  kind: 'order'
  merchant: string
  item?: string
  quantity?: number
  otherItems?: number
  reference?: string
  status?: string
  total?: HighlightMoney
}

/** A parcel and its sender-reported delivery state. */
export interface ShipmentHighlight extends HighlightEvidence {
  kind: 'shipment'
  carrier?: string
  item?: string
  status?: string
  trackingNumber?: string
  /** Sender-supplied public HTTPS tracking link validated against the carrier and parcel number. */
  trackingUrl?: string
  expectedAt?: HighlightDate
  deliveredAt?: HighlightDate
}

/** A bill or receipt with a payment role and an amount or due date. */
export interface BillHighlight extends HighlightEvidence {
  kind: 'bill'
  issuer: string
  status: 'due' | 'paid' | 'refunded' | 'autopay'
  amount?: HighlightMoney
  minimum?: HighlightMoney
  dueAt?: HighlightDate
  paidAt?: HighlightDate
}

/** A dated invitation or event. An all-day end date is exclusive. */
export interface EventHighlight extends HighlightEvidence {
  kind: 'event'
  title: string
  start: HighlightDate
  end?: HighlightDate
  location?: string
  mapImageId?: string
  status?: string
}

/** A dated booking at a hotel, restaurant, or other venue. */
export interface ReservationHighlight extends HighlightEvidence {
  kind: 'reservation'
  reservationType: 'restaurant' | 'hotel' | 'other'
  name: string
  start: HighlightDate
  end?: HighlightDate
  location?: string
  mapImageId?: string
  partySize?: number
  status?: string
}

export interface HighlightLeg {
  operator?: string
  serviceNumber?: string
  origin?: string
  destination?: string
  departure: HighlightDate
  arrival?: HighlightDate
}

/** A confirmed or changed itinerary with dated legs in source order. */
export interface TravelHighlight extends HighlightEvidence {
  kind: 'travel'
  travelType: 'flight' | 'train' | 'bus'
  legs: HighlightLeg[]
  status?: string
}

/** Indexed attachments in MIME order with their original part indices. */
export interface DocumentsHighlight extends HighlightEvidence {
  kind: 'documents'
  files: { filename: string; type: string; size: number; partIndex: number }[]
  count: number
}

export type MailHighlight =
  | OrderHighlight
  | ShipmentHighlight
  | BillHighlight
  | EventHighlight
  | ReservationHighlight
  | TravelHighlight
  | DocumentsHighlight
