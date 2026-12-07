import addressparser from 'nodemailer/lib/addressparser'
import { parseHeaderValue } from 'nodemailer/lib/mime-funcs'
import { z } from 'zod'
import { isOpenPgpKeyAttachment, openPgpSignatureType } from '../../../shared/mail-openpgp'

export const openPgpSourceLimit = 8 * 1024 * 1024
const maxDepth = 12
const maxParts = 128
const headerLimit = 32 * 1024

export class MimeProblem extends Error {
  constructor(readonly reason: 'limit' | 'malformed') {
    super(reason)
  }
}

export type MimePart = {
  part: string
  type: string
  protocol: string | undefined
  name: string | null
  encoding: string
  start: number
  body: number
  end: number
  children: MimePart[]
}

export type WireMime = { source: Buffer; all: MimePart[]; from: string | null }

export const emailAddress = z
  .email()
  .max(254)
  .transform(address => {
    const at = address.lastIndexOf('@')
    return address.slice(0, at + 1) + address.slice(at + 1).toLowerCase()
  })

function fromAddress(value: string | undefined) {
  const addresses = addressparser(value)
  if (addresses.length !== 1 || addresses[0]?.group) return null
  return emailAddress.safeParse(addresses[0]?.address).data ?? null
}

function headersAt(raw: string, start: number, end: number) {
  const firstLineEnd = raw.indexOf('\n', start)
  if (firstLineEnd === start || (firstLineEnd === start + 1 && raw[start] === '\r')) {
    return { headers: new Map<string, string>(), body: firstLineEnd + 1 }
  }
  const prefix = raw.slice(start, Math.min(end, start + headerLimit))
  const split = /\r?\n\r?\n/.exec(prefix)
  if (!split) throw new MimeProblem(end - start >= headerLimit ? 'limit' : 'malformed')
  const headers = new Map<string, string>()
  for (const line of prefix
    .slice(0, split.index)
    .replace(/\r?\n(?=[ \t])/g, '')
    .split(/\r?\n/)) {
    const header = /^([!-9;-~]+):([^\r\n]*)$/.exec(line)
    if (!header) throw new MimeProblem('malformed')
    const name = header[1]!.toLowerCase()
    if (headers.has(name)) {
      if (name.startsWith('content-')) throw new MimeProblem('malformed')
      if (name === 'from') headers.set(name, '')
      continue
    }
    headers.set(name, header[2]!.trim())
  }
  return { headers, body: start + split.index + split[0].length }
}

function delimiterAt(raw: string, start: number, end: number, marker: string) {
  if (!raw.startsWith(marker, start)) return null
  const after = start + marker.length
  const closing = raw.startsWith('--', after)
  let cursor = after + (closing ? 2 : 0)
  while (cursor < end && (raw[cursor] === ' ' || raw[cursor] === '\t')) cursor++
  if (cursor === end && closing) return { closing, next: end }
  if (raw.startsWith('\r\n', cursor)) cursor++
  return cursor < end && raw[cursor] === '\n' ? { closing, next: cursor + 1 } : null
}

function* multipartRanges(raw: string, body: number, end: number, boundary: string) {
  const marker = `--${boundary}`
  let previous: number | undefined
  let start = body
  while (start < end) {
    const delimiter = delimiterAt(raw, start, end, marker)
    if (delimiter) {
      // The line break immediately before the boundary belongs to that boundary.
      if (previous !== undefined) {
        const tail = start - (raw[start - 2] === '\r' ? 2 : 1)
        if (tail < previous) throw new MimeProblem('malformed')
        yield { start: previous, end: tail }
      }
      if (delimiter.closing) return
      previous = delimiter.next
    }
    const next = raw.indexOf(`\n${marker}`, start)
    if (next === -1) break
    start = next + 1
  }
  throw new MimeProblem('malformed')
}

function mimeName(value: string | undefined) {
  return (
    value
      ?.replace(/[\p{Cc}\p{Cf}]/gu, '')
      .slice(0, 160)
      .trim() || null
  )
}

function readPart(
  raw: string,
  start: number,
  end: number,
  part: string,
  headers: Map<string, string>,
  body: number,
) {
  const media = parseHeaderValue(headers.get('content-type') || 'text/plain', { stripComments: true })
  const disposition = parseHeaderValue(headers.get('content-disposition') || '', { stripComments: true })
  const node: MimePart = {
    part,
    start,
    body,
    end,
    type: media.value.toLowerCase(),
    protocol: media.params.protocol?.toLowerCase(),
    name: mimeName(disposition.params.filename || media.params.name),
    encoding: (headers.get('content-transfer-encoding') || '7bit').toLowerCase(),
    children: [],
  }
  return { node, boundary: media.params.boundary }
}

export function readMime(source: Buffer): WireMime {
  if (source.length > openPgpSourceLimit) throw new MimeProblem('limit')
  // Latin-1 maps one byte to one code unit, keeping offsets and non-UTF-8 data intact.
  const raw = source.toString('latin1')
  const all: MimePart[] = []
  let from: string | null = null
  function walk(start: number, end: number, part: string, depth: number): MimePart {
    if (depth > maxDepth || all.length >= maxParts) throw new MimeProblem('limit')
    const { headers, body } = headersAt(raw, start, end)
    const { node, boundary } = readPart(raw, start, end, part, headers, body)
    if (!part) from = fromAddress(headers.get('from'))
    all.push(node)
    // Attached messages are opaque. Their From and body belong to a different message.
    if (!node.type.startsWith('multipart/')) return node
    if (!boundary || !/^[0-9A-Za-z'()+_,./:=? -]{1,70}$/.test(boundary) || boundary.endsWith(' ')) {
      throw new MimeProblem('malformed')
    }
    if (!['7bit', '8bit', 'binary'].includes(node.encoding)) throw new MimeProblem('malformed')
    for (const range of multipartRanges(raw, body, end, boundary)) {
      const position = String(node.children.length + 1)
      node.children.push(walk(range.start, range.end, part ? `${part}.${position}` : position, depth + 1))
    }
    return node
  }
  walk(0, raw.length, '', 0)
  return { source, all, from }
}

function hasBinaryEntity(part: MimePart): boolean {
  return part.encoding === 'binary' || part.children.some(hasBinaryEntity)
}

export function canonicalEntity(source: Buffer, part: MimePart) {
  const wire = source.toString('latin1', part.start, part.end)
  // RFC 3156 signs the transfer-encoded MIME entity, including its original headers.
  // Reject ambiguous bare CRs and binary transfer encodings in that entity.
  if (/\r(?!\n)/.test(wire) || hasBinaryEntity(part)) {
    throw new MimeProblem('malformed')
  }
  return Buffer.from(wire.replace(/\r?\n/g, '\r\n'), 'latin1')
}

function decodeBase64(value: string) {
  const flat = value.replace(/[ \t\r\n]/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(flat) || flat.length % 4) {
    throw new MimeProblem('malformed')
  }
  return Buffer.from(flat, 'base64')
}

function decodeQuotedPrintable(value: string) {
  if (/=(?!\r?\n|[0-9a-f]{2})/i.test(value)) throw new MimeProblem('malformed')
  return Buffer.from(
    value.replace(/=[ \t]*\r?\n|=([0-9a-f]{2})/gi, (_, hex?: string) =>
      hex ? String.fromCharCode(Number.parseInt(hex, 16)) : '',
    ),
    'latin1',
  )
}

export function decodePart(source: Buffer, part: MimePart, maxBytes: number) {
  const size = part.end - part.body
  if (size > maxBytes) throw new MimeProblem('limit')
  const body = source.subarray(part.body, part.end)
  switch (part.encoding) {
    case '7bit':
    case '8bit':
    case 'binary':
      return body
    case 'base64':
      return decodeBase64(body.toString('latin1'))
    case 'quoted-printable':
      return decodeQuotedPrintable(body.toString('latin1'))
    default:
      throw new MimeProblem('malformed')
  }
}

export const isKeyPart = (part: MimePart) =>
  !part.children.length && isOpenPgpKeyAttachment({ contentType: part.type, filename: part.name || '' })

export const isPgpWrapper = (part: MimePart) =>
  part.type === 'multipart/signed' && part.protocol === openPgpSignatureType
