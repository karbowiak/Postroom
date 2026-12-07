export type ReporterReason =
  | 'insufficient-mail'
  | 'insufficient-domains'
  | 'insufficient-reports'
  | 'conflicting'
  | 'confirmation-required'
  | 'pin-expired'
  | 'unavailable'

export type SenderNotice =
  ReporterReason | 'missing-report' | 'different-reporter' | 'domain-failed' | 'unknown-delivery'

export type ReporterEvidence = {
  id: string | null
  messages: number
  domains: number
  supportingMessages: number
  supportingDomains: number
}

export type MailReporterStatus = {
  activeId: string | null
  source: 'inbox-arrivals' | 'manual' | null
  reason: ReporterReason | null
  evidence: ReporterEvidence
  history: ReporterEvidence | null
  includeHistory: boolean
  pinnedId: string | null
  pinExpiresAt: number | null
  checkedAt: number | null
}
