import { createMessage, enums, PacketList, readSignature, Signature, verify, type Key } from 'openpgp'
import {
  openPgpArmorLimit,
  openPgpSignatureType,
  type MailKeyAttachment,
  type MailSignature,
  type SignedMailPart,
} from '../../../shared/mail-openpgp'
import {
  canonicalEntity,
  decodePart,
  isKeyPart,
  isPgpWrapper,
  MimeProblem,
  type MimePart,
  type WireMime,
} from './mime'
import { checkPackets, maxSigners, OpenPgpPacketLimit, openPgpSignatureLimit } from './packets'
import { parsePublicKey, pgpBytes } from './public-key'

export type BoundKey = { key: Key; fingerprint: string; emails: string[] }

const maxWrappers = 8
const maxAttachments = 4
const budgetMs = 4000

function outcome(status: MailSignature['status'], keyId: string | null, cert?: BoundKey): MailSignature {
  return { status, keyId, fingerprint: cert?.fingerprint ?? null, emails: cert?.emails ?? [], importable: [] }
}

type KeyOffer = MailKeyAttachment & { key: Key }

export async function keyOffers(mime: WireMime) {
  const offers: KeyOffer[] = []
  for (const part of mime.all.filter(isKeyPart).slice(0, maxAttachments)) {
    try {
      const { key, fingerprint } = await parsePublicKey(decodePart(mime.source, part, openPgpArmorLimit))
      offers.push({ part: part.part || '1', name: part.name, fingerprint, key })
    } catch {
      // Some .asc files are signatures, arbitrary text or private keys.
    }
  }
  return offers
}

function coverage(part: MimePart): SignedMailPart['covers'] {
  if (!part.children.length) return [{ part: part.part, type: part.type, name: part.name }]
  return part.children.flatMap(coverage)
}

type VerifyOne = ReturnType<typeof createVerifier>

function createVerifier(binary: Buffer) {
  // format: binary keeps verification on bytes even for non-UTF-8 MIME entities.
  const message = createMessage({ binary })
  return async (packet: Signature['packets'][number], key: Key) => {
    const packets = new PacketList<typeof packet>()
    packets.push(packet)
    const result = await verify({
      message: await message,
      signature: new Signature(packets),
      verificationKeys: key,
      format: 'binary',
    })
    const checked = result.signatures[0]
    return checked ? await checked.verified.catch(() => false) : false
  }
}

async function verifyKnown(
  verifyOne: VerifyOne,
  packet: Signature['packets'][number],
  candidates: BoundKey[],
  from: string | null,
) {
  const valid: BoundKey[] = []
  for (const cert of candidates) {
    if (await verifyOne(packet, cert.key)) valid.push(cert)
  }
  const keyId = packet.issuerKeyID.toHex()
  if (valid.length > 1) return outcome('unchecked', keyId)
  const cert = valid[0]
  if (!cert) return outcome('bad', keyId, candidates.length === 1 ? candidates[0] : undefined)
  // The date claimed by a signature is not a trusted historical timestamp.
  try {
    await cert.key.getSigningKey(packet.issuerKeyID)
  } catch {
    return outcome('unusable', keyId, cert)
  }
  return outcome(from && cert.emails.includes(from) ? 'matching' : 'different', keyId, cert)
}

async function verifySigner(
  verifyOne: VerifyOne,
  packet: Signature['packets'][number],
  keys: BoundKey[],
  offers: KeyOffer[],
  from: string | null,
) {
  const keyId = packet.issuerKeyID.toHex()
  if (packet.signatureType !== enums.signature.binary && packet.signatureType !== enums.signature.text) {
    return outcome('unchecked', keyId)
  }
  const candidates = keys.filter(cert => cert.key.getKeyIDs().some(id => id.toHex() === keyId))
  if (candidates.length) return await verifyKnown(verifyOne, packet, candidates, from)
  const result = outcome('unknown', keyId)
  for (const { key, ...attachment } of offers) {
    if (key.getKeyIDs().some(id => id.toHex() === keyId) && (await verifyOne(packet, key))) {
      result.importable.push(attachment)
    }
  }
  return result
}

async function readDetached(source: Buffer, wrapper: MimePart) {
  const [entity, signaturePart] = wrapper.children
  if (wrapper.children.length !== 2 || !entity || signaturePart?.type !== openPgpSignatureType) {
    throw new MimeProblem('malformed')
  }
  const detached = decodePart(source, signaturePart, openPgpSignatureLimit * 2)
  const bytes = await pgpBytes(detached, 'SIGNATURE', openPgpSignatureLimit)
  checkPackets(bytes, 'signature')
  return { entity, signature: await readSignature({ binarySignature: bytes }) }
}

async function inspectWrapper(
  source: Buffer,
  wrapper: MimePart,
  keys: BoundKey[],
  offers: KeyOffer[],
  from: string | null,
  limits: { remaining: number; deadline: number },
): Promise<SignedMailPart> {
  const { entity, signature } = await readDetached(source, wrapper)
  const verifyOne = createVerifier(canonicalEntity(source, entity))
  const results = new Map<string, MailSignature>()
  for (const packet of signature.packets) {
    if (--limits.remaining < 0 || performance.now() > limits.deadline) throw new MimeProblem('limit')
    const result = await verifySigner(verifyOne, packet, keys, offers, from)
    results.set(JSON.stringify([result.status, result.keyId, result.fingerprint]), result)
  }
  return { part: entity.part, covers: coverage(entity), signatures: [...results.values()] }
}

export async function verifyMailMime(mime: WireMime, keys: BoundKey[], offers: KeyOffer[]) {
  const wrappers = mime.all.filter(isPgpWrapper)
  if (wrappers.length > maxWrappers) throw new MimeProblem('limit')
  const limits = { remaining: maxSigners, deadline: performance.now() + budgetMs }
  const parts: SignedMailPart[] = []
  let problem: 'limit' | 'malformed' | null = null
  for (const wrapper of wrappers) {
    try {
      parts.push(await inspectWrapper(mime.source, wrapper, keys, offers, mime.from, limits))
    } catch (error) {
      problem =
        error instanceof OpenPgpPacketLimit
          ? 'limit'
          : error instanceof MimeProblem
            ? error.reason
            : 'malformed'
      if (problem === 'limit') break
    }
  }
  return { parts, problem }
}
