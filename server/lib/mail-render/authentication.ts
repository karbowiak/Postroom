import type { ParsedMail } from 'mailparser'
import { domainToASCII } from 'node:url'

export type AuthMethod = 'spf' | 'dkim' | 'dmarc'
/** One result from the receiving server's report. `domain` is the identity it checked. */
export type AuthResult = { method: AuthMethod; result: string; domain: string | null; aligned: boolean }
/** Cached claims from the message. The reporter still needs to match the account's trusted id. */
export type AuthenticationReport = { authservId: string | null; results: AuthResult[] }
export type SenderVerdict = { reporter: string | null; results: AuthResult[]; verified: boolean }
const noReport: AuthenticationReport = { authservId: null, results: [] }

const domainOf = (value: string | undefined) => {
  const domain = value?.slice(value.lastIndexOf('@') + 1).replace(/\.$/, '')
  return domain ? domainToASCII(domain).toLowerCase() || null : null
}
/**
 * Approximates DMARC relaxed alignment, which compares organizational domains. Without a public
 * suffix list, two domains align only when they are equal or one is a subdomain of the other, so
 * sibling subdomains of one organization (mail.example.com and news.example.com) do not align.
 */
export function aligned(a: string | null, b: string | null) {
  return !!a && !!b && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a))
}
/** Comments are whitespace. A semicolon separates clauses only outside comments and quoted strings. */
function reportClauses(value: string) {
  const clauses: string[] = []
  let out = ''
  let depth = 0
  let quoted = false
  for (let at = 0; at < value.length; at++) {
    const char = value[at]!
    if (char === '\\') {
      if (!depth) out += value.slice(at, at + 2)
      at++
    } else if (!depth && !quoted && char === ';') {
      clauses.push(out)
      out = ''
    } else if (quoted || (!depth && char !== '(')) {
      out += char
      if (char === '"') quoted = !quoted
    } else if (char === '(') {
      if (!depth) out += ' '
      depth++
    } else if (char === ')') {
      depth--
    }
  }
  return quoted || depth ? [] : [...clauses, out]
}
/** One resinfo clause, for example `dkim=pass header.d=example.com header.s=one`. */
function resultOf(clause: string, fromDomain: string | null): AuthResult | null {
  const [head, ...rest] = clause.trim().split(/\s+/)
  const match = /^(spf|dkim|dmarc)(?:\/\d+)?=([a-z]+)$/i.exec(head || '')
  if (!match) return null
  const properties = new Map(
    rest.map(token => {
      const at = token.indexOf('=')
      return [token.slice(0, at).toLowerCase(), token.slice(at + 1).replace(/^"|"$/g, '')] as const
    }),
  )
  const method = match[1]!.toLowerCase() as AuthMethod
  const identity = {
    dkim: properties.get('header.d') || properties.get('header.i'),
    dmarc: properties.get('header.from'),
    spf: properties.get('smtp.mailfrom') || properties.get('smtp.helo'),
  }[method]
  const domain = domainOf(identity)
  // A DMARC result is about the From domain by definition; header.from only names it.
  const isAligned = method === 'dmarc' && !domain ? !!fromDomain : aligned(domain, fromDomain)
  return { method, result: match[2]!.toLowerCase(), domain, aligned: isAligned }
}
/**
 * Parse the topmost Authentication-Results field only. Until its id is checked it is just a claim.
 */
export function authenticationReport(
  parsed: Pick<ParsedMail, 'headerLines'>,
  address: string | null,
): AuthenticationReport {
  const raw = parsed.headerLines.find(header => header.key === 'authentication-results')?.line
  if (!raw) return noReport
  // mailparser leaves raw 8-bit header bytes as Latin-1; RFC 8616 allows UTF-8 domains here.
  // eslint-disable-next-line no-control-regex -- any character above U+00FF means it is decoded already
  const line = /[^\x00-\xff]/.test(raw) ? raw : Buffer.from(raw, 'latin1').toString('utf8')
  const [authserv, ...clauses] = reportClauses(line.slice(line.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' '))
  // RFC 8601 allows a token or quoted id followed by an optional numeric version.
  const id = /^(?:"((?:[^"\\]|\\.)+)"|([^\s()<>@,;:\\"/[\]?=]+))(?:\s+\d+)?$/.exec(authserv?.trim() || '')
  const reporter = (id?.[1]?.replace(/\\(.)/g, '$1') || id?.[2])?.toLowerCase()
  if (!reporter || !clauses.length) return noReport
  const fromDomain = address ? domainOf(address) : null
  const results = clauses.map(clause => resultOf(clause, fromDomain)).filter(result => !!result)
  return { authservId: reporter, results }
}

export function senderVerdict(report: AuthenticationReport | null, trustedId: string | null): SenderVerdict {
  if (!trustedId || report?.authservId !== trustedId) return { reporter: null, results: [], verified: false }
  const { results } = report
  return {
    reporter: trustedId,
    results,
    verified: results.some(
      result =>
        result.result === 'pass' && result.aligned && (result.method === 'dmarc' || result.method === 'dkim'),
    ),
  }
}
