import { aiSettings, cardModelAvailable, cardModelSettings, extractCardFactsWithModel } from './ai'
import type { ParsedMail } from 'mailparser'
import { db, transaction, withLease } from './db'
import { publishEvent } from './events'
import { arrivalHoldCutoff, heldArrivals } from './mail-arrival-readiness'
import { buildCardCandidates } from './mail-card-evidence'
import { captureCardSources } from './mail-card-mime'
import { reconcileCardPhotos } from './mail-card-photos'
import { completeCardFacts } from './mail-card-validation'
import {
  cardEligibility,
  cardInbox,
  cardInputJoins,
  cardResultJoins,
  cardRevision,
  cardSchemaReady,
  cardSettingsGen,
  cardSourceKey,
  extractLocalCardFacts,
  readCardInput,
  saveCardResult,
  saveCardSources,
} from './mail-card-store'
import { claimWork, enqueueWork, failWork, finishWork, workDue, type WorkItem } from './work-items'

const scanLimit = 100
const cardRunLimit = 25
const modelRunLimit = 2
const cardScope = String(cardRevision)
const workKey = `concat_ws(':',m.id,${cardRevision},${cardSourceKey},${cardSettingsGen})`

export async function captureInboxCard(folder: string, id: number, parsed: ParsedMail) {
  if (folder.toLowerCase() !== 'inbox' || !(await cardSchemaReady())) return false
  const eligible = await cardEligibility()
  const indexed = await db()
    .prepare(`SELECT 1 FROM messages m WHERE m.id=? AND ${eligible.sql}`)
    .get(id, ...eligible.params)
  if (!indexed) return false
  await saveCardSources(id, captureCardSources(parsed))
  return true
}

async function findCards(limit: number) {
  const eligible = await cardEligibility()
  return await db()
    .prepare(
      `WITH recent AS MATERIALIZED (
      SELECT m.account_id,m.id FROM messages m
      JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
      WHERE ${cardInbox} AND m.date>=CURRENT_TIMESTAMP-INTERVAL '30 days' AND ${eligible.sql}
      ORDER BY m.date DESC,m.id DESC LIMIT ${scanLimit}
    )
    SELECT m.id,${workKey} AS key
    FROM recent p JOIN messages m ON m.account_id=p.account_id AND m.id=p.id
    ${cardInputJoins} ${cardResultJoins}
    WHERE (l.message_id IS NULL OR ((${cardSettingsGen})<>0 AND r.message_id IS NULL))
      AND NOT EXISTS(SELECT 1 FROM work_items w WHERE w.account_id=m.account_id AND w.kind='card'
        AND w.item_key=${workKey} AND w.state<>'cancelled')
    ORDER BY m.date DESC,m.id DESC LIMIT ?`,
    )
    .all<{ id: number; key: string }>(...eligible.params, limit)
}

export async function queueCardCopy(id: number) {
  if (!(await cardSchemaReady())) return false
  const input = await readCardInput(id)
  if (!input || (input.localDone && (!input.settingsGeneration || input.aiDone))) return false
  const key = `${id}:${cardRevision}:${input.sourceKey}:${input.settingsGeneration}`
  return !!(await enqueueWork('card', [{ key, scope: cardScope, ref: id, at: 0 }], 'stopped'))
}

export async function mailCardsDue() {
  return (await cardSchemaReady()) && ((await workDue('card', cardScope)) || !!(await findCards(1)).length)
}

async function persistWorkResult(
  job: WorkItem,
  input: NonNullable<Awaited<ReturnType<typeof readCardInput>>>,
  layer: 'local' | 'ai',
  facts: ReturnType<typeof extractLocalCardFacts>,
  complete: boolean,
) {
  return await transaction(async () => {
    const lease = await db()
      .prepare(
        "SELECT 1 FROM work_items WHERE id=? AND state='running' AND lease_token=? AND lease_until>? FOR UPDATE",
      )
      .get(job.id, job.lease_token, Date.now())
    if (!lease) return false
    const current = await readCardInput(input.id, true)
    if (current?.sourceKey !== input.sourceKey || current.settingsGeneration !== input.settingsGeneration) {
      await finishWork([job], 'cancelled')
      return false
    }
    if (!(layer === 'local' ? current.localDone : current.aiDone)) {
      await saveCardResult(input, layer, facts)
      if (facts.length) await publishEvent('mail', { ids: [input.id] })
    }
    if (complete) await finishWork([job])
    return true
  })
}

async function deferCard(job: WorkItem, ms: number) {
  await db()
    .prepare(
      `UPDATE work_items SET state='queued',lease_token=NULL,lease_until=NULL,
       available_at=?,updated_at=?,attempts=greatest(0,attempts-1)
     WHERE id=? AND state='running' AND lease_token=?`,
    )
    .run(Date.now() + ms, Date.now(), job.id, job.lease_token)
}

async function processCard(job: WorkItem, canCall: boolean) {
  const input = job.ref ? await readCardInput(job.ref) : undefined
  if (
    !input ||
    job.item_key !== `${input.id}:${cardRevision}:${input.sourceKey}:${input.settingsGeneration}`
  ) {
    await finishWork([job], 'cancelled')
    return 0
  }
  const local = extractLocalCardFacts(input)
  const doAI = input.settingsGeneration !== 0 && !input.aiDone
  if (!(await persistWorkResult(job, input, 'local', local, !doAI)) || !doAI) return 0
  const candidates = input.aiBlocked || completeCardFacts(local) ? [] : buildCardCandidates(input)
  if (!candidates.length) {
    await persistWorkResult(job, input, 'ai', [], true)
    return 0
  }
  if (!canCall) {
    await deferCard(job, 60_000)
    return 0
  }
  return await extractCardWork(job, input, candidates)
}

async function extractCardWork(
  job: WorkItem,
  input: NonNullable<Awaited<ReturnType<typeof readCardInput>>>,
  candidates: ReturnType<typeof buildCardCandidates>,
) {
  const result = await withLease('ai:classification', async () => {
    const awaitingTags = await db()
      .prepare(`${heldArrivals} AND m.id=? LIMIT 1`)
      .get(arrivalHoldCutoff(), input.id)
    if (awaitingTags) return null
    if (!(await cardModelAvailable())) return null
    const settings = cardModelSettings(await aiSettings())
    const live = await readCardInput(input.id)
    if (!live || live.sourceKey !== input.sourceKey || live.settingsGeneration !== input.settingsGeneration) {
      await finishWork([job], 'cancelled')
      return 0
    }
    if (live.aiDone || live.aiBlocked || !settings) {
      await persistWorkResult(job, input, 'ai', [], true)
      return 0
    }
    try {
      const response = await extractCardFactsWithModel(candidates, settings)
      await persistWorkResult(job, input, 'ai', response?.facts ?? [], true)
    } catch {
      await failWork([job], 'Inbox highlight model request failed.')
    }
    return 1
  })
  if (typeof result === 'number') return result
  await deferCard(job, 60_000)
  return 0
}

export async function processMailCards() {
  if (!(await cardSchemaReady())) return { processed: 0, modelCalls: 0 }
  const copies = await findCards(cardRunLimit)
  await enqueueWork(
    'card',
    copies.map(({ id, key }) => ({ key, scope: cardScope, ref: id })),
    'stopped',
  )
  let processed = 0
  let modelCalls = 0
  const started = Date.now()
  while (processed < cardRunLimit && Date.now() - started < 45_000) {
    const [job] = await claimWork('card', 1, cardScope)
    if (!job) break
    try {
      modelCalls += await processCard(job, modelCalls < modelRunLimit)
    } catch {
      await failWork([job], 'Inbox highlight extraction failed.')
    }
    processed++
  }
  return { processed, modelCalls }
}

export async function reconcileCardEligibility() {
  if (!(await cardSchemaReady())) return
  const eligible = await cardEligibility()
  await transaction(async () => {
    for (const table of ['mail_card_sources', 'mail_card_results']) {
      await db()
        .prepare(
          `DELETE FROM ${table} c USING messages m WHERE c.account_id=m.account_id
           AND c.message_id=m.id AND NOT (${eligible.sql})`,
        )
        .run(...eligible.params)
    }
    await db()
      .prepare(
        `DELETE FROM work_items w WHERE w.kind='card' AND NOT EXISTS(
         SELECT 1 FROM messages m WHERE m.account_id=w.account_id AND m.id=w.ref AND ${eligible.sql})`,
      )
      .run(...eligible.params)
  })
  await reconcileCardPhotos()
}
