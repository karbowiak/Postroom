import { enums, readKey, unarmor } from 'openpgp'
import { openPgpArmorLimit } from '../../../shared/mail-openpgp'
import { checkPackets, openPgpKeyLimit } from './packets'

export async function pgpBytes(
  input: string | Buffer,
  kind: 'PUBLIC KEY BLOCK' | 'SIGNATURE',
  maxBytes: number,
) {
  if (typeof input !== 'string' && input[0] !== undefined && input[0] >= 128) {
    if (input.length > maxBytes) throw new Error('OpenPGP data is too large.')
    return input
  }
  const armor = (typeof input === 'string' ? input : input.toString('latin1')).trim()
  const start = `-----BEGIN PGP ${kind}-----`
  const end = `-----END PGP ${kind}-----`
  if (
    armor.length > openPgpArmorLimit ||
    !armor.startsWith(start) ||
    !armor.endsWith(end) ||
    armor.includes('-----BEGIN ', start.length) ||
    armor.indexOf(end) !== armor.length - end.length
  ) {
    throw new Error('Expected exactly one OpenPGP armor block.')
  }
  const decoded = await unarmor(armor)
  const type = kind === 'SIGNATURE' ? enums.armor.signature : enums.armor.publicKey
  if (decoded.type !== type) throw new Error('Unexpected OpenPGP armor type.')
  const bytes = Buffer.from(await new Response(decoded.data).arrayBuffer())
  if (bytes.length > maxBytes) throw new Error('OpenPGP data is too large.')
  return bytes
}

export async function parsePublicKey(input: string | Buffer) {
  const bytes = await pgpBytes(input, 'PUBLIC KEY BLOCK', openPgpKeyLimit)
  // In particular, reject secret primary keys and secret subkeys before parsing.
  checkPackets(bytes, 'key')
  const key = await readKey({ binaryKey: bytes })
  if (key.isPrivate()) throw new Error('Only public keys can be imported.')
  return { key, bytes, fingerprint: key.getFingerprint() }
}
