import { createError } from 'h3'
import { db, transaction } from '../db'
import type { MailReporterStatus } from '../../../shared/mail-reporter'
import { reporterConsensus, reporterSampleSize, type Observation } from './reporter-consensus'
import {
  eligibleReporterFolder,
  reporterObservationTtl,
  reporterReviewInterval,
  reporterSchemaReady,
} from './reporter-observations'

type ReporterState = {
  accepted_id: string | null
  pinned_id: string | null
  pin_expires_at: number | null
  include_history: boolean
  snapshot: string | null
  expires_at: number
}

type InboundObservation = Observation & { observed_at: number }

const unavailable: MailReporterStatus = {
  activeId: null,
  source: null,
  reason: 'unavailable',
  evidence: reporterConsensus([]).evidence,
  history: null,
  includeHistory: false,
  pinnedId: null,
  pinExpiresAt: null,
  checkedAt: null,
}

async function inboundSample(mailAccountId: number, since: number) {
  return await db()
    .prepare(
      `WITH ranked AS (
        SELECT sender_address AS sender,reporter,observed_at,source_digest,
          row_number() OVER (PARTITION BY split_part(sender_address,'@',-1)
            ORDER BY observed_at DESC,source_digest) AS from_domain_rank
        FROM mail_reporter_observations
        WHERE account_id=(SELECT app.current_account()) AND mail_account_id=? AND observed_at>? AND NOT imported
      )
      SELECT sender,reporter,observed_at FROM ranked
      WHERE sender IS NULL OR from_domain_rank<=8
      ORDER BY observed_at DESC,source_digest LIMIT ?`,
    )
    .all<InboundObservation>(mailAccountId, since, reporterSampleSize)
}

/** Index history is advisory. Sorting uses local indexing time, never sender Date or cross-folder UIDs. */
async function historySample(mailAccountId: number, since: number) {
  const rows = await db()
    .prepare(
      `WITH copies AS (
        SELECT m.identity,m.id,m.indexed_at,c.sender_address AS sender,c.sender_verdict->>'authservId' AS reporter,
          row_number() OVER (PARTITION BY m.identity ORDER BY m.indexed_at DESC,m.id DESC) AS copy_rank
        FROM mail_accounts a
        JOIN mailboxes b ON b.account_id=a.account_id AND b.mail_account_id=a.id
        JOIN messages m ON m.account_id=b.account_id AND m.mailbox_id=b.id
        LEFT JOIN mail_render_cache c ON c.account_id=m.account_id AND c.message_id=m.id
        LEFT JOIN mail_reporter_observations o ON o.account_id=a.account_id AND o.mail_account_id=a.id
          AND o.source_digest=c.source_digest AND o.imported
        WHERE a.account_id=(SELECT app.current_account()) AND a.id=? AND m.indexed_at>to_timestamp(?::double precision / 1000)
          AND o.source_digest IS NULL ${eligibleReporterFolder}
          AND NOT EXISTS (SELECT 1 FROM mail_accounts own WHERE lower(c.sender_address) IN (lower(own.email),lower(own.username)))
      ), ranked AS (
        SELECT *,row_number() OVER (PARTITION BY split_part(sender,'@',-1)
          ORDER BY indexed_at DESC,id DESC) AS from_domain_rank
        FROM copies WHERE copy_rank=1
      )
      SELECT sender,reporter FROM ranked WHERE sender IS NULL OR from_domain_rank<=8
      ORDER BY indexed_at DESC,id DESC LIMIT ?`,
    )
    .all<Observation>(mailAccountId, since, reporterSampleSize)
  return reporterConsensus(rows).evidence
}

function reporterChoice(row: ReporterState | null, inbound: InboundObservation[], now: number) {
  const { evidence, reason } = reporterConsensus(inbound)
  const pin = row?.pinned_id
  if (pin) {
    const expires = row.pin_expires_at ?? 0
    const fresh = reporterConsensus(
      inbound.filter(vote => vote.observed_at > expires - reporterObservationTtl),
    )
    if (expires <= now) return { evidence, activeId: null, reason: 'pin-expired' } as const
    if (fresh.reason === 'conflicting' || (fresh.evidence.id && fresh.evidence.id !== pin)) {
      return { evidence, activeId: null, reason: 'conflicting' } as const
    }
    return { evidence, activeId: pin, reason: null }
  }
  if (row?.accepted_id && evidence.id && evidence.id !== row.accepted_id) {
    return { evidence, activeId: null, reason: 'confirmation-required' } as const
  }
  return { evidence, activeId: evidence.id, reason }
}

/** Called with the mail account row locked so a settings change and a refresh cannot race. */
async function refreshReporter(mailAccountId: number, now: number): Promise<MailReporterStatus> {
  const row = await db()
    .prepare('SELECT * FROM mail_reporter_state WHERE mail_account_id=?')
    .get<ReporterState>(mailAccountId)
  if (row?.snapshot && row.expires_at > now) return JSON.parse(row.snapshot) as MailReporterStatus
  const since = now - reporterObservationTtl
  const inbound = await inboundSample(mailAccountId, since)
  const chosen = reporterChoice(row, inbound, now)
  const status: MailReporterStatus = {
    ...chosen,
    source: chosen.activeId ? (row?.pinned_id ? 'manual' : 'inbox-arrivals') : null,
    history: row?.include_history ? await historySample(mailAccountId, since) : null,
    includeHistory: row?.include_history ?? false,
    pinnedId: row?.pinned_id ?? null,
    pinExpiresAt: row?.pin_expires_at ?? null,
    checkedAt: now,
  }
  const observationExpiry = inbound.at(-1)?.observed_at
  const pinExpiry = status.pinExpiresAt
  const expiresAt = Math.min(
    now + reporterReviewInterval,
    observationExpiry === undefined ? Infinity : observationExpiry + reporterObservationTtl,
    pinExpiry && pinExpiry > now ? pinExpiry : Infinity,
  )
  await db()
    .prepare(
      `INSERT INTO mail_reporter_state(mail_account_id,accepted_id,snapshot,expires_at) VALUES(?,?,?::text::jsonb,?)
       ON CONFLICT(account_id,mail_account_id) DO UPDATE SET accepted_id=excluded.accepted_id,
         snapshot=excluded.snapshot,expires_at=excluded.expires_at`,
    )
    .run(mailAccountId, row?.accepted_id ?? status.activeId, JSON.stringify(status), expiresAt)
  return status
}

async function lockReporterAccount(mailAccountId: number) {
  if (!(await db().prepare('SELECT id FROM mail_accounts WHERE id=? FOR UPDATE').get(mailAccountId))) {
    throw createError({ statusCode: 404, message: 'Mail account not found.' })
  }
}

export async function mailReporterStatus(mailAccountId: number) {
  if (!(await reporterSchemaReady())) return unavailable
  return await transaction(async () => {
    await lockReporterAccount(mailAccountId)
    return await refreshReporter(mailAccountId, Date.now())
  })
}

type ReporterChange =
  { action: 'pin'; id: string } | { action: 'reset' } | { action: 'history'; enabled: boolean }

export async function changeMailReporter(mailAccountId: number, change: ReporterChange) {
  if (!(await reporterSchemaReady())) {
    throw createError({
      statusCode: 503,
      message: 'Sender report settings are available after the database update.',
    })
  }
  return await transaction(async () => {
    await lockReporterAccount(mailAccountId)
    const now = Date.now()
    const conflict = 'ON CONFLICT(account_id,mail_account_id) DO UPDATE SET expires_at=0,'
    switch (change.action) {
      case 'pin':
        await db()
          .prepare(
            `INSERT INTO mail_reporter_state(mail_account_id,accepted_id,pinned_id,pin_expires_at) VALUES(?,?,?,?)
             ${conflict} accepted_id=excluded.accepted_id,pinned_id=excluded.pinned_id,pin_expires_at=excluded.pin_expires_at`,
          )
          .run(mailAccountId, change.id, change.id, now + reporterObservationTtl)
        break
      case 'reset':
        await db()
          .prepare(
            'UPDATE mail_reporter_state SET pinned_id=NULL,pin_expires_at=NULL,accepted_id=NULL,expires_at=0 WHERE mail_account_id=?',
          )
          .run(mailAccountId)
        break
      case 'history':
        await db()
          .prepare(
            `INSERT INTO mail_reporter_state(mail_account_id,include_history) VALUES(?,?)
             ${conflict} include_history=excluded.include_history`,
          )
          .run(mailAccountId, change.enabled)
        break
    }
    return await refreshReporter(mailAccountId, now)
  })
}

export async function reporterForMessage(messageId: number, digest: string | null) {
  if (!(await reporterSchemaReady())) return { status: unavailable, knownDelivery: false }
  return await transaction(async () => {
    const row = await db()
      .prepare(
        `SELECT a.id FROM messages m
         JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
         JOIN mail_accounts a ON a.account_id=b.account_id AND a.id=b.mail_account_id
         WHERE m.id=? FOR UPDATE OF a`,
      )
      .get<{ id: number }>(messageId)
    if (!row) return { status: unavailable, knownDelivery: false }
    const now = Date.now()
    const status = await refreshReporter(row.id, now)
    const knownDelivery =
      !!digest &&
      !!(await db()
        .prepare(
          `SELECT 1 FROM messages m
         JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
         JOIN mail_accounts a ON a.account_id=b.account_id AND a.id=b.mail_account_id
         JOIN mail_reporter_observations o ON o.account_id=a.account_id AND o.mail_account_id=a.id
         WHERE m.id=? AND a.id=? AND o.source_digest=? AND o.observed_at>? AND NOT o.imported
         ${eligibleReporterFolder}`,
        )
        .get(messageId, row.id, digest, now - reporterObservationTtl))
    return { status, knownDelivery }
  })
}

/** Only reports from the currently accepted receiving service can enable tracking links. */
export async function trustedReporters(mailAccountIds: number[]) {
  const ids = [...new Set(mailAccountIds)]
  const reports = await Promise.all(
    ids.map(async id => [id, (await mailReporterStatus(id)).activeId] as const),
  )
  return new Map(reports)
}
