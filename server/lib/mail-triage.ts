import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import type { ImapFlow } from 'imapflow'
import { db, transaction, withLease } from './db'
import { classificationEligibility } from './mail-classification-scope'
import { inMailAccountScope } from './mail-accounts'
import { executeMailAction, recoverArchivedBatch } from './mail-actions'
import { ArchiveSkipped, hasArchiveHttpStatus, type ArchiveSnapshotMember } from './mail-archive-guard'
import { dayBounds, mailDay, winningBundleJoin } from './mail-grouped'
import { mailFolder } from './mail-preferences'
import { filters } from './search'

const reviewDuration = 10 * 60_000
const executeDuration = 24 * 60 * 60_000
const resultRetention = 7 * executeDuration
const pinned = `(m.is_flagged OR EXISTS (
  SELECT 1 FROM jsonb_array_elements_text(m.flags) f WHERE lower(f.value)=chr(92)||'flagged'
))`
const id = z.number().int().positive()
export const triagePreviewSchema = z
  .object({
    day: mailDay,
    mailAccountId: id.optional(),
    unread: z.boolean().optional(),
    flagged: z.boolean().optional(),
    hasAttachments: z.boolean().optional(),
    tagId: id.optional(),
    bundleTagId: id.optional(),
  })
  .strict()
  .refine(value => !value.tagId || !value.bundleTagId, 'Choose a tag filter or a winning bundle.')
export const triageExecuteSchema = z.object({ batch: id }).strict()
export const triageIdSchema = z.uuid()
type TriageScope = z.infer<typeof triagePreviewSchema>

type PreviewAccount = {
  mailAccountId: number
  archiveFolder: string | null
  eligible: number
  pinned: number
  unavailable: number
}
type Operation = {
  id: string
  context: string
  preview: string
  expires_at: number
  confirmed_at: number | null
}
type Batch = {
  mail_account_id: number
  destination: string
  request_id: string
  expected: string
  result: string | null
}

async function archiveDestination(mailAccountId: number) {
  try {
    const path = await inMailAccountScope(mailAccountId, () => mailFolder('archive'))
    return path.toLowerCase() === 'inbox' ? null : path
  } catch (error) {
    if (hasArchiveHttpStatus(error, 404, 409)) return null
    throw error
  }
}

async function triageMembership(input: TriageScope) {
  const filter = await filters(input)
  const clean = await classificationEligibility()
  return {
    join: input.bundleTagId ? winningBundleJoin : '',
    where: `lower(b.path)='inbox' AND b.selectable=1 AND ${dayBounds('?')}${filter.sql}
      AND (${clean.sql})${input.bundleTagId ? ' AND winner.id=?' : ''}`,
    params: [
      input.day,
      input.day,
      ...filter.params,
      ...clean.params,
      ...(input.bundleTagId ? [input.bundleTagId] : []),
    ],
  }
}

async function createBatches(operationId: string, input: TriageScope) {
  const inboxes = await db()
    .prepare(
      "SELECT DISTINCT mail_account_id AS id FROM mailboxes WHERE lower(path)='inbox' AND selectable=1",
    )
    .all<{ id: number }>()
  const destinations = await Promise.all(
    inboxes.map(async ({ id }) => ({
      id,
      path: await archiveDestination(id),
    })),
  )
  const scope = await triageMembership(input)
  return await db()
    .prepare(
      `WITH destinations AS (
      SELECT * FROM jsonb_to_recordset(?::text::jsonb) d(id bigint,path text)
    ), matching AS MATERIALIZED (
      SELECT m.id,m.mailbox_id,m.uid,b.uid_validity,m.flags,m.date,${pinned} AS is_flagged,m.identity,
        b.mail_account_id,d.path
      FROM messages m JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
      LEFT JOIN destinations d ON d.id=b.mail_account_id ${scope.join}
      WHERE ${scope.where}
    ), eligible AS (
      SELECT *, (row_number() OVER (PARTITION BY mail_account_id ORDER BY date DESC,id DESC)-1)/100 AS chunk
      FROM matching WHERE path IS NOT NULL AND NOT is_flagged
    ), snapshots AS (
      SELECT mail_account_id,path,chunk,jsonb_agg(
        jsonb_build_object('id',id,'mailboxId',mailbox_id,'uid',uid,'uidValidity',uid_validity,
          'flags',flags,'date',date,'identity',identity) ORDER BY date DESC,id DESC
      ) AS expected FROM eligible GROUP BY mail_account_id,path,chunk
    ), inserted AS (
      INSERT INTO mail_triage_batches(operation_id,sequence,mail_account_id,destination,request_id,expected)
      SELECT ?::uuid,row_number() OVER (ORDER BY mail_account_id,chunk),mail_account_id,path,gen_random_uuid(),expected
      FROM snapshots
    )
    SELECT mail_account_id AS "mailAccountId",path AS "archiveFolder",
      count(*) FILTER (WHERE NOT is_flagged AND path IS NOT NULL) AS eligible,
      count(*) FILTER (WHERE is_flagged) AS pinned,
      count(*) FILTER (WHERE NOT is_flagged AND path IS NULL) AS unavailable
    FROM matching GROUP BY mail_account_id,path ORDER BY mail_account_id`,
    )
    .all<PreviewAccount>(JSON.stringify(destinations), ...scope.params, operationId)
}

export async function previewTriage(input: TriageScope) {
  const operationId = randomUUID()
  await transaction(async () => {
    await db()
      .prepare("INSERT INTO mail_triage(id,context,preview,expires_at) VALUES(?,?::text::jsonb,'[]',?)")
      .run(operationId, JSON.stringify(input), Date.now() + reviewDuration)
    const accounts = await createBatches(operationId, input)
    await db()
      .prepare('UPDATE mail_triage SET preview=?::text::jsonb WHERE id=?')
      .run(JSON.stringify(accounts), operationId)
  })
  return await triageStatus(operationId)
}

async function getOperation(operationId: string) {
  const operation = await db().prepare('SELECT * FROM mail_triage WHERE id=?').get<Operation>(operationId)
  if (!operation) throw createError({ statusCode: 404, message: 'Archive review not found.' })
  return operation
}

type BatchStatus = {
  batch: number
  complete: boolean
  size: number
  archived: number
  skipped: number
  failed: number
  uncertain: number
  undoActionId: string | null
}
async function batchStatuses(operationId: string) {
  return await db()
    .prepare(
      `SELECT b.sequence AS batch,b.result IS NOT NULL AS complete,jsonb_array_length(b.expected) AS size,
      coalesce(jsonb_array_length(a.changes),0) AS archived,
      coalesce((b.result->>'skipped')::int,0) + f.skipped AS skipped,
      f.failed AS failed,
      f.uncertain AS uncertain,CASE WHEN jsonb_array_length(a.changes)>0 AND a.undone_by IS NULL
        AND a.state<>'running' THEN a.id END AS "undoActionId"
    FROM mail_triage_batches b LEFT JOIN mail_actions a
      ON a.account_id=b.account_id AND a.request_key=b.request_id::text AND b.result IS NOT NULL
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE item->>'status'='skipped') AS skipped,
        count(*) FILTER (WHERE item->>'status'='uncertain') AS uncertain,
        count(*) FILTER (WHERE item->>'status' IS NULL) AS failed
      FROM jsonb_array_elements(a.failures) item
    ) f WHERE b.operation_id=? ORDER BY b.sequence`,
    )
    .all<BatchStatus>(operationId)
}

function sum<T>(rows: T[], read: (row: T) => number) {
  return rows.reduce((total, row) => total + read(row), 0)
}

export async function triageStatus(operationId: string) {
  const operation = await getOperation(operationId)
  const accounts = JSON.parse(operation.preview) as PreviewAccount[]
  const batches = await batchStatuses(operationId)
  const pending = batches.filter(batch => !batch.complete)
  const expired = operation.expires_at <= Date.now()
  return {
    id: operation.id,
    scope: JSON.parse(operation.context) as TriageScope,
    accounts,
    eligible: sum(accounts, account => account.eligible),
    pinned: sum(accounts, account => account.pinned),
    unavailable: sum(accounts, account => account.unavailable),
    confirmed: operation.confirmed_at !== null,
    expiresAt: operation.expires_at,
    expired,
    archived: sum(batches, batch => batch.archived),
    skipped: sum(batches, batch => batch.skipped),
    failed: sum(batches, batch => batch.failed),
    uncertain: sum(batches, batch => batch.uncertain),
    remaining: sum(pending, batch => batch.size),
    nextBatch: expired ? null : (pending[0]?.batch ?? null),
    undoActionIds: batches.flatMap(batch => batch.undoActionId ?? []),
  }
}

async function runTriageBatch(
  batch: Batch,
  input: TriageScope,
  makeClient?: () => ImapFlow | Promise<ImapFlow>,
) {
  const members = JSON.parse(batch.expected) as ArchiveSnapshotMember[]
  const messageIds = members.map(member => member.id)
  if (await recoverArchivedBatch(batch.request_id, messageIds)) return {}
  if ((await archiveDestination(batch.mail_account_id)) !== batch.destination) {
    return { skipped: members.length }
  }
  const scope = await triageMembership(input)
  const matches = db().prepare(`SELECT 1 FROM messages m
      JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id ${scope.join}
      WHERE ${scope.where} AND NOT ${pinned} AND m.id=? AND b.mail_account_id=?
        AND m.date=?::timestamptz AND m.identity=? AND m.mailbox_id=? AND m.uid=? AND b.uid_validity=?
        AND m.flags @> ?::text::jsonb AND m.flags <@ ?::text::jsonb`)
  try {
    await executeMailAction(
      {
        action: 'archive',
        requestId: batch.request_id,
        messageIds,
        mailAccountId: batch.mail_account_id,
        folder: batch.destination,
      },
      makeClient,
      undefined,
      {
        mailAccountId: batch.mail_account_id,
        destination: batch.destination,
        members: new Map(members.map(member => [member.id, member])),
        checkMembership: async member => {
          const flags = JSON.stringify(member.flags)
          return !!(await matches.get(
            ...scope.params,
            member.id,
            batch.mail_account_id,
            member.date,
            member.identity,
            member.mailboxId,
            member.uid,
            member.uidValidity,
            flags,
            flags,
          ))
        },
      },
    )
    return {}
  } catch (error) {
    // A recorded action owns the result and may need sync reconciliation. Never replay it.
    if (await recoverArchivedBatch(batch.request_id, messageIds)) return {}
    if (error instanceof ArchiveSkipped || hasArchiveHttpStatus(error, 404, 409)) {
      return { skipped: members.length }
    }
    throw error
  }
}

export async function executeTriage(
  operationId: string,
  sequence: number,
  makeClient?: () => ImapFlow | Promise<ImapFlow>,
) {
  await getOperation(operationId)
  const outcome = await withLease(`mail-triage:${operationId}`, async () => {
    const operation = await getOperation(operationId)
    const batch = await db()
      .prepare('SELECT * FROM mail_triage_batches WHERE operation_id=? AND sequence=?')
      .get<Batch>(operationId, sequence)
    if (!batch) throw createError({ statusCode: 404, message: 'Archive batch not found.' })
    if (batch.result !== null) return { status: await triageStatus(operationId) }
    const status = await triageStatus(operationId)
    if (status.expired) throw createError({ statusCode: 410, message: 'The archive review expired.' })
    if (status.nextBatch !== sequence) {
      throw createError({ statusCode: 409, message: 'Continue the next archive batch.' })
    }
    if (!status.confirmed) {
      const now = Date.now()
      await db()
        .prepare('UPDATE mail_triage SET confirmed_at=?,expires_at=? WHERE id=?')
        .run(now, now + executeDuration, operationId)
    }
    const result = await runTriageBatch(batch, JSON.parse(operation.context), makeClient)
    await db()
      .prepare('UPDATE mail_triage_batches SET result=?::text::jsonb WHERE operation_id=? AND sequence=?')
      .run(JSON.stringify(result), operationId, sequence)
    return { status: await triageStatus(operationId) }
  })
  if ('skipped' in outcome) {
    throw createError({ statusCode: 409, message: 'An archive batch is running. Refresh its status.' })
  }
  return outcome.status
}

export async function pruneTriage(now: number) {
  await db()
    .prepare('DELETE FROM mail_triage WHERE expires_at<? OR (confirmed_at IS NULL AND expires_at<?)')
    .run(now - resultRetention, now)
}
