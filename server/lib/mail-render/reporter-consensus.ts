import type { ReporterEvidence, ReporterReason } from '../../../shared/mail-reporter'

export type Observation = { sender: string | null; reporter: string | null }
export const reporterSampleSize = 40

/** The newest vote per sender domain counts, including quiet and uncached messages. */
export function reporterConsensus(recent: Observation[]): {
  evidence: ReporterEvidence
  reason: ReporterReason | null
} {
  const messages = new Map<string, number>()
  const domains = new Map<string, string | null>()
  for (const { sender, reporter } of recent) {
    if (reporter) messages.set(reporter, (messages.get(reporter) ?? 0) + 1)
    const domain = sender?.slice(sender.lastIndexOf('@') + 1).toLowerCase()
    if (domain && !domains.has(domain)) domains.set(domain, reporter)
  }
  const [candidate, count = 0] = [...messages].sort((a, b) => b[1] - a[1])[0] ?? []
  const supportingDomains = candidate ? [...domains.values()].filter(id => id === candidate).length : 0
  const id =
    candidate &&
    count >= recent.length * 0.75 &&
    supportingDomains >= 5 &&
    supportingDomains >= domains.size * 0.75
      ? candidate
      : null
  const evidence = {
    id,
    messages: recent.length,
    domains: domains.size,
    supportingMessages: count,
    supportingDomains,
  }
  return { evidence, reason: id ? null : insufficientEvidence(recent.length, domains.size, messages.size) }
}

function insufficientEvidence(messages: number, domains: number, reporters: number): ReporterReason {
  if (reporters > 1) return 'conflicting'
  if (messages < 5) return 'insufficient-mail'
  if (domains < 5) return 'insufficient-domains'
  return 'insufficient-reports'
}
