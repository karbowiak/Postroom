import { createHash } from 'node:crypto'
import { db, transaction } from '../db'
import type { MailAccount } from '../mail-accounts'
import type { Observation } from './reporter-consensus'

const day = 86_400_000
export const reporterObservationTtl = 30 * day
export const reporterReviewInterval = day
const storedObservations = 400

let schemaReady = false
export async function reporterSchemaReady() {
  schemaReady ||= !!(await db()
    .prepare("SELECT 1 WHERE to_regclass('app.mail_reporter_state') IS NOT NULL")
    .get())
  return schemaReady
}

export function sourceDigest(source: Buffer) {
  return createHash('sha256').update(source).digest('hex')
}

const excludedFlags = new Set(['\\deleted', '\\draft', '\\junk', '$junk', 'junk'])

export async function recordInboundReporter(
  service: MailAccount | undefined,
  delivery: { digest: string; received: Date | undefined; flags: Set<string> | undefined },
  vote: Observation,
) {
  if (
    !service ||
    !delivery.received ||
    [...(delivery.flags ?? [])].some(flag => excludedFlags.has(flag.toLowerCase()))
  ) {
    return
  }
  const now = Date.now()
  if (!(+delivery.received >= now - reporterObservationTtl && +delivery.received <= now)) return
  // The sync can outlive a settings change. Lock the same account row as review and reset.
  const owner = await db()
    .prepare(
      'SELECT id FROM mail_accounts WHERE id=? AND host=? AND port=? AND security=? AND username=? AND email=? FOR UPDATE',
    )
    .get(service.id, service.host, service.port, service.security, service.user, service.email)
  if (!owner || (vote.sender && (await isOwnAddress(vote.sender)))) return
  await insertObservation(service.id, delivery.digest, now, vote)
}

async function isOwnAddress(sender: string) {
  return await db()
    .prepare('SELECT 1 FROM mail_accounts WHERE lower(?) IN (lower(email),lower(username)) LIMIT 1')
    .get(sender)
}

/** A local IMAP APPEND can land in the Inbox without crossing the receiving boundary. */
export async function recordReporterImport(mailAccountId: number, source: Buffer) {
  if (!(await reporterSchemaReady())) return
  await transaction(async () => {
    if (!(await db().prepare('SELECT id FROM mail_accounts WHERE id=? FOR UPDATE').get(mailAccountId))) return
    await insertObservation(mailAccountId, sourceDigest(source), Date.now(), null)
  })
}

async function insertObservation(
  mailAccountId: number,
  digest: string,
  now: number,
  vote: Observation | null,
) {
  const account = 'account_id=(SELECT app.current_account()) AND mail_account_id=?'
  const result = await db()
    .prepare(
      `INSERT INTO mail_reporter_observations(mail_account_id,source_digest,observed_at,sender_address,reporter,imported)
       VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    )
    .run(mailAccountId, digest, now, vote?.sender ?? null, vote?.reporter ?? null, !vote)
  if (!result.changes) return
  await db()
    .prepare(
      `DELETE FROM mail_reporter_observations WHERE ${account} AND (observed_at<=? OR source_digest IN (
          SELECT source_digest FROM mail_reporter_observations WHERE ${account}
          ORDER BY observed_at DESC,source_digest OFFSET ?
        ))`,
    )
    .run(mailAccountId, now - reporterObservationTtl, mailAccountId, storedObservations)
  await db().prepare(`UPDATE mail_reporter_state SET expires_at=0 WHERE ${account}`).run(mailAccountId)
}

export const eligibleReporterFolder = `
  AND NOT EXISTS (
    SELECT 1 FROM mailboxes root WHERE root.account_id=b.account_id AND root.mail_account_id=b.mail_account_id
      AND (root.path=b.path OR starts_with(b.path,root.path || root.delimiter))
      AND (
        lower(coalesce(root.special_use,'')) IN ('\\sent','\\drafts','\\trash','\\junk')
        OR lower(root.name) IN ('sent','sent items','sent mail','draft','drafts','trash','deleted items','bin','junk','spam')
        OR root.path IN (a.folders::jsonb->>'sent',a.folders::jsonb->>'drafts',a.folders::jsonb->>'trash',a.folders::jsonb->>'junk')
      )
  )
  AND NOT jsonb_exists_any(lower(m.flags::text)::jsonb, ARRAY['\\draft','\\deleted','\\junk','$junk','junk'])`
