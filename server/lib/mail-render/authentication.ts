import type { ParsedMail } from 'mailparser'
import { domainToASCII } from 'node:url'

export type AuthMethod = 'spf' | 'dkim' | 'dmarc'
/** One result from the receiving server's report. `domain` is the identity it checked. */
export type AuthResult = { method: AuthMethod; result: string; domain: string | null; aligned: boolean }
/**
 * What the receiving server reported about the sender, stored with the render cache. A saved
 * sender grant loads remote content only when `verified` is true.
 */
export type SenderVerdict = { reporter: string | null; results: AuthResult[]; verified: boolean }
export const unverified: SenderVerdict = { reporter: null, results: [], verified: false }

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
/** Removes RFC 5322 comments, such as "(2048-bit key)", outside quoted strings. */
function withoutComments(value: string) {
  let out = ''
  let depth = 0
  let quoted = false
  for (let at = 0; at < value.length; at++) {
    const char = value[at]!
    if (char === '\\') {
      if (!depth) out += value.slice(at, at + 2)
      at++
    } else if (quoted || (!depth && char !== '(')) {
      out += char
      if (char === '"') quoted = !quoted
    } else if (char === '(') {
      depth++
    } else if (char === ')') {
      depth--
    }
  }
  return out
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
 * The verdict from the topmost Authentication-Results header only. The receiving server prepends its
 * own report, so every header below it may have been written by the sender (RFC 8601, section 5).
 * A grant applies on a DMARC pass, or on a DKIM pass whose signing domain aligns with From. SPF
 * checks the envelope sender, not From, so it never verifies the sender on its own.
 */
export function senderVerdict(
  parsed: Pick<ParsedMail, 'headerLines'>,
  address: string | null,
): SenderVerdict {
  const raw = parsed.headerLines.find(header => header.key === 'authentication-results')?.line
  if (!raw) return unverified
  // mailparser leaves raw 8-bit header bytes as Latin-1; RFC 8616 allows UTF-8 domains here.
  // eslint-disable-next-line no-control-regex -- any character above U+00FF means it is decoded already
  const line = /[^\x00-\xff]/.test(raw) ? raw : Buffer.from(raw, 'latin1').toString('utf8')
  const value = withoutComments(line.slice(line.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' '))
  const [authserv, ...clauses] = value.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/)
  const fromDomain = address ? domainOf(address) : null
  const results = clauses.map(clause => resultOf(clause, fromDomain)).filter(result => !!result)
  return {
    reporter: authserv?.trim().split(/\s+/)[0] || null,
    results,
    verified: results.some(
      result =>
        result.result === 'pass' && result.aligned && (result.method === 'dmarc' || result.method === 'dkim'),
    ),
  }
}
