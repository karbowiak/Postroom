import { createError } from 'h3'
import { openPgpArmorLimit, type MailSignatureEvidence } from '../../../shared/mail-openpgp'
import { db } from '../db'
import { mailSource } from '../mail-fetch'
import { decodePart, isKeyPart, isPgpWrapper, MimeProblem, openPgpSourceLimit, readMime } from './mime'
import { importPublicKey, readPublicKeys } from './store'
import { keyOffers, verifyMailMime } from './verify'

const maxActive = 4
let active = 0

async function bounded<T>(work: () => Promise<T>) {
  if (active >= maxActive) {
    throw createError({ statusCode: 429, message: 'Signature checks are busy. Try again shortly.' })
  }
  active++
  try {
    return await work()
  } finally {
    active--
  }
}

async function mailAccountOf(id: number) {
  const row = await db()
    .prepare(
      'SELECT b.mail_account_id AS id FROM messages m JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id WHERE m.id=?',
    )
    .get<{ id: number | null }>(id)
  if (!row?.id) throw createError({ statusCode: 404, message: 'Message not found.' })
  return row.id
}

function problem(reason: NonNullable<MailSignatureEvidence['problem']>): MailSignatureEvidence {
  return { from: null, parts: [], keyAttachments: [], problem: reason }
}

async function checkedSource(id: number): Promise<{ source: Buffer } | { evidence: MailSignatureEvidence }> {
  try {
    return { source: await mailSource(id, openPgpSourceLimit) } as const
  } catch (error) {
    const overLimit = error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 413
    return { evidence: problem(overLimit ? 'limit' : 'unavailable') } as const
  }
}

export async function inspectMailSignatures(id: number): Promise<MailSignatureEvidence> {
  const mailAccountId = await mailAccountOf(id)
  return await bounded(async () => {
    const original = await checkedSource(id)
    if ('evidence' in original) return original.evidence
    return await inspectOpenPgpSource(original.source, mailAccountId)
  })
}

async function inspectOpenPgpSource(source: Buffer, mailAccountId: number): Promise<MailSignatureEvidence> {
  try {
    const mime = readMime(source)
    const offers = await keyOffers(mime)
    const keyAttachments = offers.map(({ part, name, fingerprint }) => ({ part, name, fingerprint }))
    const known = mime.all.some(isPgpWrapper) ? await readPublicKeys(mailAccountId).catch(() => null) : []
    if (!known) return { ...problem('key-store'), from: mime.from }
    return { from: mime.from, keyAttachments, ...(await verifyMailMime(mime, known, offers)) }
  } catch (error) {
    return problem(error instanceof MimeProblem ? error.reason : 'malformed')
  }
}

export async function importMailKeyAttachment(
  id: number,
  part: string,
  fingerprint: string,
  address: string,
) {
  const mailAccountId = await mailAccountOf(id)
  return await bounded(async () => {
    const source = await mailSource(id, openPgpSourceLimit)
    let bytes: Buffer
    try {
      const node = readMime(source).all.find(node => (node.part || '1') === part && isKeyPart(node))
      if (!node) throw new MimeProblem('malformed')
      bytes = decodePart(source, node, openPgpArmorLimit)
    } catch {
      throw createError({
        statusCode: 400,
        message: 'This MIME part is not a supported OpenPGP key attachment.',
      })
    }
    return await importPublicKey(mailAccountId, bytes, address, fingerprint)
  })
}
