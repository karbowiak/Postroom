import type { MailHighlight } from '../../shared/mail-highlight'
import { db, hash } from './db'
import { classificationEligibility } from './mail-classification-scope'
import { extractDocumentHighlight } from './mail-card-mime'
import { cardHtmlBytes, extractMarkupHighlights } from './mail-card-markup'
import { highlightLayer, sensitiveCardMail } from './mail-card-validation'
import { composeCardHighlight } from './mail-card-compose'
import { trustedReporters } from './mail-render/trusted-reporter'
import { senderVerdict, type AuthenticationReport } from './mail-render/authentication'

export const cardRevision = 1
let schemaReady = false
export async function cardSchemaReady() {
  // The live dev process may reload code before a restart applies its migrations.
  schemaReady ||= !!(await db()
    .prepare("SELECT 1 WHERE to_regclass('app.mail_card_results') IS NOT NULL")
    .get())
  return schemaReady
}

export const cardInbox = "lower(b.path)='inbox'"
export async function cardEligibility() {
  const eligible = await classificationEligibility('m', ['junk', 'sent', 'drafts', 'trash', 'outbox'])
  return {
    sql: `${eligible.sql}
      AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(m.flags) f
        WHERE lower(f.value) IN (chr(92)||'deleted',chr(92)||'draft'))`,
    params: eligible.params,
  }
}

/** Source map shares its joins with the worker, the read path and backfill eligibility. */
export const cardInputJoins = `JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
  LEFT JOIN mail_card_sources s ON s.account_id=m.account_id AND s.message_id=m.id
  LEFT JOIN mail_render_cache c ON c.account_id=m.account_id AND c.message_id=m.id
  LEFT JOIN app_settings a ON a.account_id=m.account_id AND a.key='ai.classification'`
export const cardSourceKey = `encode(sha256(convert_to(concat_ws('|',
  m.content_hash,m.attachments::text,coalesce(c.cached_at,0),coalesce(s.input_digest,'')), 'UTF8')), 'hex')`
export const cardSettingsGen = `CASE WHEN (a.value::jsonb->>'enabled')='true' AND
  ((a.value::jsonb->>'engine')='chat' OR (a.value::jsonb#>>'{extraction,enabled}')='true')
  THEN a.updated_at ELSE 0 END`
const aiBlocked = `EXISTS(SELECT 1 FROM mail_annotations n JOIN mail_tags t
  ON t.account_id=n.account_id AND t.id=n.tag_id
  WHERE n.account_id=m.account_id AND n.identity=m.identity AND n.state='accepted'
    AND lower(t.name::text) IN ('security','health'))`

export type CardInput = {
  id: number
  sender: string
  subject: string
  text: string
  attachments: string
  html: string | null
  calendars: string | null
  listMail: boolean
  sourceKey: string
  settingsGeneration: number
  localDone: boolean
  aiDone: boolean
  aiBlocked: boolean
}
export const cardResultJoins = `LEFT JOIN mail_card_results l ON l.account_id=m.account_id AND l.message_id=m.id
    AND l.layer='local' AND l.extractor_revision=${cardRevision} AND l.source_key=${cardSourceKey}
  LEFT JOIN mail_card_results r ON r.account_id=m.account_id AND r.message_id=m.id
    AND r.layer='ai' AND r.extractor_revision=${cardRevision} AND r.source_key=${cardSourceKey}
    AND r.settings_generation=(${cardSettingsGen}) AND r.settings_generation<>0`

export async function readCardInput(id: number, lock = false) {
  const eligible = await cardEligibility()
  return await db()
    .prepare(
      `SELECT m.id,left(m.sender,500) AS sender,left(m.subject,500) AS subject,left(m.text,8000) AS text,
       m.attachments,c.html,s.calendars,coalesce(s.list_mail,false) AS "listMail",
       ${cardSourceKey} AS "sourceKey",${cardSettingsGen} AS "settingsGeneration",
       l.message_id IS NOT NULL AS "localDone",r.message_id IS NOT NULL AS "aiDone",
       ${aiBlocked} AS "aiBlocked"
     FROM messages m ${cardInputJoins} ${cardResultJoins}
     WHERE m.id=? AND ${cardInbox} AND ${eligible.sql} ${lock ? 'FOR UPDATE OF m' : ''}`,
    )
    .get<CardInput>(id, ...eligible.params)
}

export async function saveCardSources(
  messageId: number,
  input: { calendars: MailHighlight[]; listMail: boolean },
) {
  await db()
    .prepare(
      `INSERT INTO mail_card_sources(message_id,input_digest,extractor_revision,calendars,list_mail)
     VALUES(?,?,?,?::text::jsonb,?)
     ON CONFLICT(account_id,message_id) DO UPDATE SET input_digest=excluded.input_digest,
       extractor_revision=excluded.extractor_revision,calendars=excluded.calendars,list_mail=excluded.list_mail
     WHERE mail_card_sources.input_digest<>excluded.input_digest`,
    )
    .run(
      messageId,
      hash(JSON.stringify(input)),
      cardRevision,
      JSON.stringify(input.calendars),
      input.listMail,
    )
}

export function extractLocalCardFacts(input: CardInput) {
  const docs = extractDocumentHighlight(JSON.parse(input.attachments))
  const items = sensitiveCardMail(`${input.subject}\n${input.text}`)
    ? []
    : [...decodeHighlights(input.calendars), ...(input.html ? extractMarkupHighlights(input.html) : [])]
  const unique = new Map<string, MailHighlight>()
  for (const item of items) {
    const { source: _source, evidence: _evidence, confidence: _confidence, ...fields } = item
    const key = JSON.stringify(fields)
    if (!unique.has(key)) unique.set(key, item)
  }
  const facts = [...unique.values()].slice(0, docs ? 3 : 4)
  if (docs) facts.push(docs)
  return facts
}

export async function saveCardResult(input: CardInput, layer: 'local' | 'ai', facts: MailHighlight[]) {
  const generation = layer === 'ai' ? input.settingsGeneration : 0
  const digest = hash(
    JSON.stringify({
      revision: cardRevision,
      layer,
      generation,
      sender: input.sender,
      subject: input.subject,
      text: input.text,
      html: input.html && Buffer.from(input.html).subarray(0, cardHtmlBytes).toString('utf8'),
      calendars: input.calendars,
      attachments: input.attachments,
      listMail: input.listMail,
    }),
  )
  const outcome = facts.length ? 'ready' : !input.calendars || !input.html ? 'partial' : 'no_match'
  await db()
    .prepare(
      `INSERT INTO mail_card_results(message_id,layer,source_key,input_digest,extractor_revision,
       settings_generation,outcome,entities,updated_at) VALUES(?,?,?,?,?,?,?,?::text::jsonb,?)
     ON CONFLICT(account_id,message_id,layer) DO UPDATE SET source_key=excluded.source_key,
       input_digest=excluded.input_digest,extractor_revision=excluded.extractor_revision,
       settings_generation=excluded.settings_generation,outcome=excluded.outcome,entities=excluded.entities,
       updated_at=excluded.updated_at`,
    )
    .run(
      input.id,
      layer,
      input.sourceKey,
      digest,
      cardRevision,
      generation,
      outcome,
      JSON.stringify(highlightLayer.parse(facts)),
      Date.now(),
    )
}

function decodeHighlights(json: string | null) {
  return json ? (highlightLayer.safeParse(JSON.parse(json)).data ?? []) : []
}

export async function mailHighlights(messageIds: number[]) {
  const highlights = new Map<number, MailHighlight>()
  if (!messageIds.length || !(await cardSchemaReady())) return highlights
  const eligible = await cardEligibility()
  const rows = await db()
    .prepare(
      `SELECT m.id,b.mail_account_id,c.sender_verdict,l.entities AS local,
       CASE WHEN NOT ${aiBlocked} THEN r.entities END AS ai
     FROM messages m ${cardInputJoins} ${cardResultJoins}
     WHERE m.id IN (${messageIds.map(() => '?').join(',')}) AND ${eligible.sql}
       AND (l.message_id IS NOT NULL OR r.message_id IS NOT NULL)`,
    )
    .all<{
      id: number
      mail_account_id: number | null
      sender_verdict: string | null
      local: string | null
      ai: string | null
    }>(...messageIds, ...eligible.params)
  const linked: typeof rows = []
  for (const row of rows) {
    const local = decodeHighlights(row.local)
    const ai = decodeHighlights(row.ai)
    const result = composeCardHighlight(local, ai)
    if (result) highlights.set(row.id, result)
    if (result?.kind === 'shipment' && result.trackingUrl) linked.push(row)
  }
  const trusted = await trustedReporters(
    linked.flatMap(row => (row.mail_account_id === null ? [] : [row.mail_account_id])),
  )
  for (const row of linked) {
    const fact = highlights.get(row.id)
    if (fact?.kind !== 'shipment') continue
    const report = row.sender_verdict ? (JSON.parse(row.sender_verdict) as AuthenticationReport) : null
    const reporter = row.mail_account_id === null ? null : (trusted.get(row.mail_account_id) ?? null)
    if (Array.isArray(report?.results) && senderVerdict(report, reporter).verified) continue
    const { trackingUrl: _trackingUrl, ...shipment } = fact
    highlights.set(row.id, shipment)
  }
  return highlights
}
