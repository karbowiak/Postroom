export const openPgpArmorLimit = 96 * 1024
export const openPgpSignatureType = 'application/pgp-signature'
export const openPgpKeyType = 'application/pgp-keys'

export const hasOpenPgpSignature = (parts: { contentType: string }[]) =>
  parts.some(part => part.contentType.toLowerCase() === openPgpSignatureType)

export const isOpenPgpKeyAttachment = (part: { contentType: string; filename: string }) =>
  part.contentType.toLowerCase() === openPgpKeyType || /\.asc$/i.test(part.filename)

export type MailPublicKey = {
  fingerprint: string
  emails: string[]
}

export type MailKeyAttachment = {
  part: string
  name: string | null
  fingerprint: string
}

export type MailSignature = {
  status: 'matching' | 'different' | 'unknown' | 'bad' | 'unusable' | 'unchecked'
  keyId: string | null
  fingerprint: string | null
  emails: string[]
  importable: MailKeyAttachment[]
}

export type SignedMailPart = {
  part: string
  covers: { part: string; type: string; name: string | null }[]
  signatures: MailSignature[]
}

export type MailSignatureEvidence = {
  from: string | null
  parts: SignedMailPart[]
  keyAttachments: MailKeyAttachment[]
  problem: 'unavailable' | 'limit' | 'malformed' | 'key-store' | null
}
