import { createError } from 'h3'
import { z } from 'zod'
import type { MailPublicKey } from '../../../shared/mail-openpgp'
import { db, transaction } from '../db'
import { emailAddress } from './mime'
import { parsePublicKey } from './public-key'
import type { BoundKey } from './verify'

const maxKeys = 64
const maxAddresses = 16
export const openPgpFingerprint = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
export const keyEmails = z
  .array(emailAddress)
  .min(1)
  .max(maxAddresses)
  .transform(values => [...new Set(values)])

type KeyRow = { fingerprint: string; emails: string }

const emails = `coalesce((SELECT jsonb_agg(b.email ORDER BY b.email)::text FROM mail_public_key_bindings b
  WHERE b.account_id=k.account_id AND b.mail_account_id=k.mail_account_id AND b.fingerprint=k.fingerprint),'[]') AS emails`

async function assertMailAccount(mailAccountId: number, lock = false) {
  const sql = lock
    ? 'SELECT id FROM mail_accounts WHERE id=? FOR UPDATE'
    : 'SELECT id FROM mail_accounts WHERE id=?'
  if (!(await db().prepare(sql).get(mailAccountId))) {
    throw createError({ statusCode: 404, message: 'Mail account not found.' })
  }
}

function publicKeyView(row: KeyRow): MailPublicKey {
  return { fingerprint: row.fingerprint, emails: JSON.parse(row.emails) as string[] }
}

export async function listPublicKeys(mailAccountId: number) {
  await assertMailAccount(mailAccountId)
  const rows = await db()
    .prepare(
      `SELECT k.fingerprint,${emails}
      FROM mail_public_keys k WHERE k.mail_account_id=? ORDER BY k.imported_at DESC,k.fingerprint LIMIT ${maxKeys}`,
    )
    .all<KeyRow>(mailAccountId)
  return { keys: rows.map(publicKeyView) }
}

export async function readPublicKeys(mailAccountId: number): Promise<BoundKey[]> {
  const rows = await db()
    .prepare(
      `SELECT k.fingerprint,k.public_key AS bytes,${emails}
      FROM mail_public_keys k WHERE k.mail_account_id=? ORDER BY k.fingerprint LIMIT ${maxKeys}`,
    )
    .all<KeyRow & { bytes: Uint8Array }>(mailAccountId)
  const keys: BoundKey[] = []
  for (const row of rows) {
    const parsed = await parsePublicKey(Buffer.from(row.bytes))
    if (parsed.fingerprint !== row.fingerprint) {
      throw new Error('Public key fingerprint does not match the stored certificate.')
    }
    keys.push({
      key: parsed.key,
      fingerprint: parsed.fingerprint,
      emails: JSON.parse(row.emails) as string[],
    })
  }
  return keys
}

async function writeBindings(mailAccountId: number, fingerprint: string, addresses: string[]) {
  for (const email of addresses) {
    await db()
      .prepare(
        'INSERT INTO mail_public_key_bindings(mail_account_id,fingerprint,email) VALUES(?,?,?) ON CONFLICT DO NOTHING',
      )
      .run(mailAccountId, fingerprint, email)
  }
}

async function parseImport(input: string | Buffer) {
  try {
    return await parsePublicKey(input)
  } catch {
    throw createError({
      statusCode: 400,
      message: 'Import one supported OpenPGP public key. Private keys are not accepted.',
    })
  }
}

export async function importPublicKey(
  mailAccountId: number,
  input: string | Buffer,
  address: string,
  expected?: string,
) {
  const { bytes, fingerprint } = await parseImport(input)
  if (expected && expected !== fingerprint) {
    throw createError({
      statusCode: 409,
      message: 'The attachment fingerprint changed. Check the original again.',
    })
  }
  return await transaction(async () => {
    await assertMailAccount(mailAccountId, true)
    const existing = await db()
      .prepare('SELECT 1 FROM mail_public_keys WHERE mail_account_id=? AND fingerprint=?')
      .get(mailAccountId, fingerprint)
    if (!existing) {
      const { count } = await db()
        .prepare('SELECT count(*)::int AS count FROM mail_public_keys WHERE mail_account_id=?')
        .one<{ count: number }>(mailAccountId)
      if (count >= maxKeys) {
        throw createError({ statusCode: 409, message: 'Remove a public key before importing another.' })
      }
    }
    const current = await db()
      .prepare('SELECT email FROM mail_public_key_bindings WHERE mail_account_id=? AND fingerprint=?')
      .all<{ email: string }>(mailAccountId, fingerprint)
    if (current.length >= maxAddresses && !current.some(row => row.email === address)) {
      throw createError({ statusCode: 409, message: 'This public key already has 16 mailbox addresses.' })
    }
    // Keep an existing certificate intact. Re-importing the same fingerprint cannot drop a revocation.
    await db()
      .prepare(
        'INSERT INTO mail_public_keys(mail_account_id,fingerprint,public_key) VALUES(?,?,?) ON CONFLICT DO NOTHING',
      )
      .run(mailAccountId, fingerprint, bytes)
    await writeBindings(mailAccountId, fingerprint, [address])
    return { fingerprint }
  })
}

export async function setPublicKeyEmails(mailAccountId: number, fingerprint: string, addresses: string[]) {
  return await transaction(async () => {
    await assertMailAccount(mailAccountId, true)
    if (
      !(await db()
        .prepare('SELECT 1 FROM mail_public_keys WHERE mail_account_id=? AND fingerprint=?')
        .get(mailAccountId, fingerprint))
    ) {
      throw createError({ statusCode: 404, message: 'Public key not found.' })
    }
    await db()
      .prepare('DELETE FROM mail_public_key_bindings WHERE mail_account_id=? AND fingerprint=?')
      .run(mailAccountId, fingerprint)
    await writeBindings(mailAccountId, fingerprint, addresses)
    return { ok: true }
  })
}

export async function removePublicKey(mailAccountId: number, fingerprint: string) {
  return await transaction(async () => {
    await assertMailAccount(mailAccountId, true)
    const { changes } = await db()
      .prepare('DELETE FROM mail_public_keys WHERE mail_account_id=? AND fingerprint=?')
      .run(mailAccountId, fingerprint)
    if (!changes) throw createError({ statusCode: 404, message: 'Public key not found.' })
    return { ok: true }
  })
}
