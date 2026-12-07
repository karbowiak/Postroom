import { enums } from 'openpgp'

export const openPgpKeyLimit = 64 * 1024
export const openPgpSignatureLimit = 24 * 1024
export const maxSigners = 8
export class OpenPgpPacketLimit extends Error {}

const publicKeyTags = new Set<number>([
  enums.packet.publicKey,
  enums.packet.publicSubkey,
  enums.packet.userID,
  enums.packet.userAttribute,
  enums.packet.signature,
])

function invalid(): never {
  throw new Error('Unsupported or malformed OpenPGP packets.')
}

/** Before OpenPGP.js parses packet bodies, bound the outer packet lengths and recursive subpackets. */
function definiteLength(bytes: Buffer, offset: number, subpacket = false) {
  const first = bytes[offset]
  if (first === undefined) invalid()
  if (first < 192) return { length: first, offset: offset + 1 }
  if (first === 255) {
    if (offset + 5 > bytes.length) invalid()
    return { length: bytes.readUInt32BE(offset + 1), offset: offset + 5 }
  }
  const second = bytes[offset + 1]
  if ((subpacket || first < 224) && second !== undefined) {
    return { length: (first - 192) * 256 + second + 192, offset: offset + 2 }
  }
  return invalid()
}

function oldLength(bytes: Buffer, offset: number, format: number) {
  if (format === 3) invalid()
  const width = 2 ** format
  if (offset + width > bytes.length) invalid()
  return { length: bytes.readUIntBE(offset, width), offset: offset + width }
}

function signatureSubpackets(body: Buffer, offset: number, width: number, depth: number) {
  if (offset + width > body.length) invalid()
  const end = offset + width + body.readUIntBE(offset, width)
  if (end > body.length) invalid()
  let cursor = offset + width
  let count = 0
  while (cursor < end) {
    if (++count > 64) invalid()
    const sub = definiteLength(body, cursor, true)
    cursor = sub.offset + sub.length
    const type = body[sub.offset]
    if (!sub.length || cursor > end || type === undefined) invalid()
    if ((type & 0x7f) === 32) checkSignature(body.subarray(sub.offset + 1, cursor), depth + 1)
  }
  return end
}

function checkSignature(body: Buffer, depth = 0) {
  // Only a certificate's subkey binding may need one level of embedded signature.
  if (depth > 1 || body.length > 8192) invalid()
  const version = body[0]
  if (version !== 4 && version !== 5 && version !== 6) invalid()
  const width = version === 6 ? 4 : 2
  const unhashed = signatureSubpackets(body, 4, width, depth)
  signatureSubpackets(body, unhashed, width, depth)
}

function checkKeyPacket(body: Buffer) {
  const version = body[0]
  if (version !== 4 && version !== 5 && version !== 6) invalid()
  const material = version === 4 ? 6 : 10
  if (body.length < material + 2 || body.length > 4096) invalid()
  const algorithm = body[5]
  if (algorithm === undefined) invalid()
  // RSA, ElGamal and DSA begin with the size of the modulus or prime.
  if ([1, 2, 3, 16, 17].includes(algorithm) && body.readUInt16BE(material) > 8192) invalid()
}

export function checkPackets(input: Uint8Array, kind: 'key' | 'signature') {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  const maximum = kind === 'key' ? 64 : maxSigners
  let offset = 0
  let count = 0
  while (offset < bytes.length) {
    const header = bytes[offset++]!
    if (++count > maximum) throw new OpenPgpPacketLimit('Too many OpenPGP packets.')
    if (!(header & 0x80)) invalid()
    const modern = Boolean(header & 0x40)
    const tag = modern ? header & 0x3f : (header >> 2) & 0xf
    const frame = modern ? definiteLength(bytes, offset) : oldLength(bytes, offset, header & 3)
    offset = frame.offset + frame.length
    if (!frame.length || offset > bytes.length) invalid()
    checkPacket(tag, bytes.subarray(frame.offset, offset), kind, count)
  }
  if (!count) invalid()
}

function checkPacket(tag: number, body: Buffer, kind: 'key' | 'signature', count: number) {
  if (kind === 'signature' ? tag !== enums.packet.signature : !publicKeyTags.has(tag)) invalid()
  if (kind === 'key' && (tag === enums.packet.publicKey) !== (count === 1)) invalid()
  if (tag === enums.packet.signature) checkSignature(body)
  if (tag === enums.packet.publicKey || tag === enums.packet.publicSubkey) checkKeyPacket(body)
}
