import { simpleParser } from 'mailparser'
import { afterAll, expect, it, vi } from 'vitest'
import { authDb } from '../server/lib/accounts'
import { setRequestAccountResolver } from '../server/lib/account-context'
import {
  aiSettings,
  classifierRevision,
  enqueueClassification,
  processClassifications,
  saveAISettings,
} from '../server/lib/ai'
import { ollama } from '../server/lib/ollama'
import { db, hash, transaction } from '../server/lib/db'
import { getMailAccount } from '../server/lib/mail-accounts'
import { recordInboundReporter } from '../server/lib/mail-render/reporter-observations'
import { buildCardCandidates, cardPromptEvidence, selectedCardFacts } from '../server/lib/mail-card-evidence'
import { extractMarkupHighlights } from '../server/lib/mail-card-markup'
import { captureCardSources, extractDocumentHighlight } from '../server/lib/mail-card-mime'
import { mailHighlights, readCardInput, saveCardResult, saveCardSources } from '../server/lib/mail-card-store'
import { cardDate, cardMoney } from '../server/lib/mail-card-validation'
import { processMailCards, queueCardCopy } from '../server/lib/mail-cards'
import { announceReadyArrivals } from '../server/lib/mail-arrivals'
import { MAIL_ARRIVAL_HOLD_MS } from '../server/lib/mail-arrival-readiness'
import { listBundleMembers, listGroupedMail } from '../server/lib/mail-grouped'
import { changeTags, listTags } from '../server/lib/tags'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import getMailTool from '../server/mcp/tools/mail-get'

vi.mock('@nuxtjs/mcp-toolkit/server', () => ({ defineMcpTool: (definition: unknown) => definition }))
vi.mock(import('../server/lib/ollama'), async importOriginal => ({
  ...(await importOriginal()),
  assertLocalModel: vi.fn(),
  ollama: vi.fn(),
}))

const user = (name: string) =>
  createTestAccount({
    host: 'mail.example.test',
    port: 993,
    user: `${name}@example.test`,
    password: 'fixture',
  })
const alice = await user('cards-bramble')
const bob = await user('cards-hawthorn')
const decisionUser = await user('cards-decision')
afterAll(async () => {
  for (const account of [alice, bob, decisionUser]) {
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
})

async function inbox() {
  return (
    await db()
      .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
      .run(await testMailAccountId())
  ).lastInsertRowid
}

async function copy(box: number, uid: number, attachments: unknown[] = []) {
  return (
    await db()
      .prepare(
        `INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at,attachments)
     VALUES(?,?,'Fixture','2027-02-09 12:00Z',?,'now',?::text::jsonb)`,
      )
      .run(box, uid, `fixture-${uid}`, JSON.stringify(attachments))
  ).lastInsertRowid
}

const pdf = { index: 4, filename: 'Bramble itinerary.pdf', contentType: 'application/pdf', size: 125 }
const pickup = {
  kind: 'order',
  source: 'markup',
  confidence: 'confirmed-source',
  evidence: ['jsonld:0'],
  merchant: 'Bramble Shop',
  item: 'Notebook',
  reference: 'BRAMBLE-42',
  total: { amount: '24.00', currency: 'DKK' },
} as const

const orderSelection = {
  kind: 'order',
  facts: [
    { field: 'merchant', candidate: 0 },
    { field: 'item', candidate: 1 },
    { field: 'total', candidate: 2 },
  ],
}

async function orderCopy(box: number, uid: number) {
  const id = await copy(box, uid)
  await db()
    .prepare('UPDATE messages SET subject=?,sender=?,text=?,date=CURRENT_TIMESTAMP WHERE id=?')
    .run('Order confirmed', 'Bramble Shop <orders@example.test>', 'Item: Notebook\nTotal: 24.00 DKK', id)
  return id
}

async function recordArrival(id: number, now: number) {
  await db()
    .prepare('INSERT INTO mail_arrivals(id,message_id,created_at,expires_at) VALUES(?,?,?,?)')
    .run(`fictional-arrival-${id}`, id, now, now + 60_000)
}

it('extracts schema.org graph references, scoped microdata and MIME evidence without dereferencing links', async () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@id': '#offer', '@type': 'Offer', itemOffered: { name: 'Notebook' } },
      {
        '@type': 'Order',
        merchant: { name: 'Bramble Shop' },
        orderNumber: 'BRAMBLE-42',
        acceptedOffer: { '@id': '#offer' },
        price: '24.00',
        priceCurrency: 'DKK',
        potentialAction: { target: 'https://example.test/secret?token=fiction' },
      },
    ],
  })}</script>
  <div itemscope itemtype="https://schema.org/ParcelDelivery" itemref="eta">
    <span itemprop="carrier" itemscope itemtype="https://schema.org/Organization">
      <meta itemprop="name" content="Hawthorn Parcel">
    </span>
    <meta itemprop="deliveryStatus" content="https://schema.org/DeliveryInTransit">
  </div>
  <time id="eta" itemprop="expectedArrivalUntil" datetime="2027-02-10"></time>
  <script type="application/ld+json">{"@context":"https://arbitrary.test","@type":"Order"}</script>`
  const facts = extractMarkupHighlights(html)
  expect(facts).toHaveLength(2)
  expect(facts[0]).toMatchObject({ ...pickup, evidence: expect.any(Array) })
  expect(facts[1]).toMatchObject({
    kind: 'shipment',
    carrier: 'Hawthorn Parcel',
    status: 'In Transit',
    expectedAt: { iso: '2027-02-10' },
  })
  expect(JSON.stringify(facts)).not.toContain('fiction')
  const link = 'https://www.postnord.dk/en/tools/track-and-trace?shipmentId=AA123456785DK'
  const tracked = extractMarkupHighlights(`<a href="${link}"><span>Track your parcel</span></a>`)
  expect(tracked).toMatchObject([{ kind: 'shipment', trackingUrl: link, trackingNumber: 'AA123456785DK' }])
  for (const invalid of [
    link.replace('www.postnord.dk', 'www.postnord.dk.example.test'),
    link.replace('https://', 'https://bramble@'),
    link.replace('85DK', '86DK'),
    link + '&token=fiction',
  ]) {
    expect(extractMarkupHighlights(`<a href="${invalid}">Track package</a>`)).toEqual([])
  }
  const raw = [
    'From: Bramble Studio <calendar@example.test>',
    'MIME-Version: 1.0',
    'Content-Type: text/calendar; method=REQUEST',
    'Content-Disposition: inline',
    '',
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:fictional-invite',
    'SUMMARY:Studio visit',
    'DTSTART;TZID=Europe/Copenhagen:20270209T164300',
    'DTEND;TZID=Europe/Copenhagen:20270209T174300',
    'LOCATION:Bramble Studio',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const { calendars } = captureCardSources(await simpleParser(raw))
  expect(calendars).toMatchObject([
    {
      kind: 'event',
      source: 'calendar',
      title: 'Studio visit',
      start: { iso: '2027-02-09T16:43:00', zone: 'Europe/Copenhagen' },
    },
  ])
  expect(extractDocumentHighlight([{ ...pdf, index: 0, inline: true }, pdf])).toMatchObject({
    kind: 'documents',
    count: 1,
    files: [{ partIndex: 4, type: 'application/pdf' }],
  })
})

it('rejects unsupported dates, money, and model claims and omits private or nontransactional evidence', () => {
  expect(cardDate('04/05/2027')).toBeUndefined()
  expect(cardDate('2027-02-29')).toBeUndefined()
  expect(cardMoney('2.34', '$')).toBeUndefined()
  const mail = {
    sender: 'Bramble Shop <orders@example.test>',
    subject: 'Order confirmed',
    listMail: false,
    text: 'Item: Notebook\nTotal: 24.00 DKK\nMerchant: https://example.test/redeem?token=fiction',
  }
  const candidates = buildCardCandidates(mail)
  expect(JSON.stringify(cardPromptEvidence(candidates))).not.toMatch(/example\.test|fiction/)
  const entity = {
    kind: 'order',
    facts: [
      { field: 'merchant', candidate: 0 },
      { field: 'item', candidate: 1 },
      { field: 'total', candidate: 2 },
    ],
  }
  expect(selectedCardFacts({ entities: [entity] }, candidates)).toMatchObject([
    {
      kind: 'order',
      merchant: 'Bramble Shop',
      item: 'Notebook',
      total: { amount: '24.00', currency: 'DKK' },
    },
  ])
  expect(
    selectedCardFacts(
      { entities: [{ ...entity, facts: [{ field: 'merchant', candidate: 1 }] }] },
      candidates,
    ),
  ).toEqual([])
  expect(selectedCardFacts({ entities: [{ ...entity, item: 'Unsubstantiated' }] }, candidates)).toEqual([])
  expect(buildCardCandidates({ ...mail, text: mail.text + '\nYour verification code is 010291' })).toEqual([])
  expect(buildCardCandidates({ ...mail, subject: 'Weekly newsletter', listMail: true })).toEqual([])
})

it('scopes sources and results to the message copy, cascades deletions and hides disabled AI instantly', async () => {
  const id = await alice.run(async () => {
    const message = await copy(await inbox(), 1, [pdf])
    await saveAISettings({ ...(await aiSettings()), engine: 'chat', model: 'fixture-chat' })
    await saveCardSources(message, { calendars: [], listMail: false })
    const input = (await readCardInput(message))!
    await saveCardResult(input, 'local', [extractDocumentHighlight([pdf])!])
    await saveCardResult(input, 'ai', [
      { ...pickup, source: 'ai', confidence: 'supported', evidence: ['line:1'] },
    ])
    expect((await mailHighlights([message])).get(message)?.kind).toBe('order')
    return message
  })
  await bob.run(async () => {
    expect((await mailHighlights([id])).size).toBe(0)
    expect(
      await db().prepare('SELECT message_id FROM mail_card_sources WHERE message_id=?').get(id),
    ).toBeNull()
    await expect(saveCardSources(id, { calendars: [], listMail: false })).rejects.toThrow(/foreign key/i)
  })
  await alice.run(async () => {
    await saveAISettings({ ...(await aiSettings()), enabled: false })
    expect((await mailHighlights([id])).get(id)?.kind).toBe('documents')
    await db().prepare('DELETE FROM messages WHERE id=?').run(id)
    for (const table of ['mail_card_sources', 'mail_card_results']) {
      expect(await db().prepare(`SELECT message_id FROM ${table} WHERE message_id=?`).get(id)).toBeNull()
    }
  })
})

it('publishes the queued card in grouped and bundle pages and exposes only the opt-in MCP projection', async () => {
  const id = await alice.run(async () => {
    const box = (await db().prepare("SELECT id FROM mailboxes WHERE path='INBOX'").one<{ id: number }>()).id
    const id = await copy(box, 2, [pdf])
    const older = await copy(box, 3)
    const tag = (await listTags()).find(item => item.name === 'Purchases')!
    await changeTags({ messageIds: [id, older], tagId: tag.id, action: 'apply' })
    expect(await queueCardCopy(id)).toBe(true)
    expect(await processMailCards()).toMatchObject({ modelCalls: 0 })
    const bundle = await listBundleMembers({ bundleTagId: tag.id, day: '2027-02-09' })
    expect(bundle.messages.find(message => message.id === id)?.highlight?.kind).toBe('documents')
    await changeTags({ messageIds: [older], tagId: tag.id, action: 'remove' })
    const grouped = await listGroupedMail({})
    expect(grouped.days.flatMap(day => day.rows)).toContainEqual(
      expect.objectContaining({
        kind: 'message',
        message: expect.objectContaining({ id, highlight: expect.objectContaining({ kind: 'documents' }) }),
      }),
    )
    const shipment = await copy(box, 4)
    const trackingUrl = 'https://www.postnord.dk/en/tools/track-and-trace?shipmentId=AA123456785DK'
    const shipmentFacts = extractMarkupHighlights(`<a href="${trackingUrl}">Track package</a>`)
    const senderReport = {
      authservId: 'mx.fixture.test',
      results: [{ method: 'dkim', result: 'pass', aligned: true }],
    }
    await db()
      .prepare(
        'INSERT INTO mail_render_cache(message_id,sender_address,sender_verdict,cached_at) VALUES(?,?,?::text::jsonb,?)',
      )
      .run(shipment, 'orders@bramble.example.test', JSON.stringify(senderReport), Date.now())
    await saveCardResult((await readCardInput(shipment))!, 'local', shipmentFacts)
    expect((await mailHighlights([shipment])).get(shipment)).not.toHaveProperty('trackingUrl')
    const mailAccount = await getMailAccount(await testMailAccountId())
    for (let n = 0; n < 5; n++) {
      const sender = `orders@store-${n}.example.test`
      await transaction(() =>
        recordInboundReporter(
          mailAccount,
          { digest: hash(sender), received: new Date(), flags: new Set() },
          { sender, reporter: senderReport.authservId },
        ),
      )
    }
    expect((await mailHighlights([shipment])).get(shipment)).toMatchObject({ trackingUrl })
    return id
  })
  setRequestAccountResolver(() => ({ accountId: alice.id, mcpScopes: ['mail.read'] }))
  try {
    const args = { id, offset: 0, length: 10, includeHighlights: undefined }
    const extra = {
      requestId: 1,
      signal: new AbortController().signal,
      sendNotification: vi.fn(),
      sendRequest: vi.fn(),
    } satisfies Parameters<typeof getMailTool.handler>[1]
    const original = await getMailTool.handler(args, extra)
    expect(original).toMatchObject({
      structuredContent: expect.not.objectContaining({ highlight: expect.anything() }),
    })
    const response = await getMailTool.handler({ ...args, includeHighlights: true }, extra)
    expect(response).toMatchObject({
      structuredContent: {
        highlight: { untrusted: true, source: 'attachments', facts: { kind: 'documents', count: 1 } },
      },
      content: [{ type: 'text', text: expect.stringContaining('"untrusted":true') }],
    })
  } finally {
    setRequestAccountResolver(undefined)
  }
})

it('uses one structured chat request to publish tags and grounded facts for an Inbox arrival', async () => {
  await bob.run(async () => {
    const tag = (await listTags()).find(item => item.name === 'Purchases')!
    const id = await orderCopy(await inbox(), 1)
    const settings = await saveAISettings({
      ...(await aiSettings()),
      engine: 'chat',
      model: 'fixture-chat',
      senderMemory: false,
      autoApply: true,
    })
    await recordArrival(id, Date.now())
    await enqueueClassification([id], settings)
    vi.mocked(ollama).mockResolvedValue({
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 500,
      eval_count: 60,
      message: {
        content: JSON.stringify({
          tags: [{ tagId: tag.id, score: 0.99, reason: 'Order confirmation.' }],
          entities: [orderSelection],
        }),
      },
    })
    expect(await processClassifications()).toMatchObject({ processed: 1 })
    expect(ollama).toHaveBeenCalledExactlyOnceWith(
      '/api/chat',
      settings,
      expect.objectContaining({
        format: expect.objectContaining({ additionalProperties: false }),
      }),
    )
    const grouped = await listGroupedMail({})
    expect(grouped.days[0]?.rows[0]).toMatchObject({
      kind: 'message',
      message: {
        id,
        tags: [expect.objectContaining({ id: tag.id })],
        highlight: { kind: 'order', source: 'ai', confidence: 'supported', item: 'Notebook' },
      },
    })
  })
})

it('applies Decision tags before extracting, releases a slow arrival and retries highlights through card work', async () => {
  await decisionUser.run(async () => {
    const defaultSettings = await aiSettings()
    expect(defaultSettings.extraction).toEqual({ enabled: false, model: null })
    const id = await orderCopy(await inbox(), 1)
    expect((await readCardInput(id))?.settingsGeneration).toBe(0)
    const settings = await saveAISettings({
      ...defaultSettings,
      model: 'fixture-decision',
      senderMemory: false,
      autoApply: true,
      extraction: { enabled: true, model: 'fixture-extraction' },
    })
    expect(await classifierRevision(settings)).toBe(
      await classifierRevision({ ...settings, extraction: defaultSettings.extraction }),
    )
    const tags = await listTags()
    const started = Date.now()
    await recordArrival(id, started)
    await enqueueClassification([id], settings)
    vi.mocked(ollama).mockClear()
    expect(await processMailCards()).toMatchObject({ modelCalls: 0 })
    expect(ollama).not.toHaveBeenCalled()

    const extractionStarted = Promise.withResolvers<undefined>()
    let failExtraction = () => {}
    vi.mocked(ollama).mockImplementation(async path => {
      if (path === '/v1/systemone') {
        return {
          answers: Object.fromEntries(
            tags.map(tag => [`tag_${tag.id}`, { type: 'noul', noul: tag.name === 'Purchases' ? 0.99 : 0 }]),
          ),
        }
      }
      const extraction = Promise.withResolvers<never>()
      failExtraction = () => extraction.reject(new Error('Fixture model timeout'))
      extractionStarted.resolve(undefined)
      return await extraction.promise
    })
    const processing = processClassifications()
    let restoreClock = () => {}
    try {
      await Promise.race([extractionStarted.promise, processing])
      expect(ollama).toHaveBeenNthCalledWith(1, '/v1/systemone', settings, expect.anything())
      expect(ollama).toHaveBeenNthCalledWith(
        2,
        '/api/chat',
        expect.objectContaining({ engine: 'chat', model: 'fixture-extraction' }),
        expect.objectContaining({ model: 'fixture-extraction', format: expect.anything() }),
      )
      expect(await db().prepare("SELECT 1 FROM mail_annotations WHERE state='accepted'").get()).toBeTruthy()
      await announceReadyArrivals()
      const arrival = () => db().prepare('SELECT announced_at FROM mail_arrivals WHERE message_id=?').get(id)
      expect(await arrival()).toEqual({ announced_at: null })

      const clock = vi.spyOn(Date, 'now').mockReturnValue(started + MAIL_ARRIVAL_HOLD_MS)
      restoreClock = () => clock.mockRestore()
      await announceReadyArrivals()
      expect(await arrival()).toEqual({ announced_at: started + MAIL_ARRIVAL_HOLD_MS })
      expect((await mailHighlights([id])).has(id)).toBe(false)
    } finally {
      failExtraction()
      restoreClock()
      await processing
    }
    expect(await db().prepare("SELECT state FROM work_items WHERE kind='classify'").get()).toEqual({
      state: 'done',
    })

    vi.mocked(ollama)
      .mockReset()
      .mockResolvedValue({
        done: true,
        message: { content: JSON.stringify({ entities: [orderSelection] }) },
      })
    await db().prepare("UPDATE work_items SET available_at=0 WHERE kind='card'").run()
    expect(await processMailCards()).toMatchObject({ modelCalls: 1 })
    expect(ollama).toHaveBeenCalledExactlyOnceWith(
      '/api/chat',
      expect.objectContaining({ model: 'fixture-extraction' }),
      expect.objectContaining({ model: 'fixture-extraction' }),
    )
    expect((await mailHighlights([id])).get(id)).toMatchObject({ kind: 'order', source: 'ai' })
  })
})

it('shares the rolling-minute and UTC-day extraction budgets across arrivals and catch-up', async () => {
  await decisionUser.run(async () => {
    const box = (await db().prepare("SELECT id FROM mailboxes WHERE path='INBOX'").one<{ id: number }>()).id
    const id = await orderCopy(box, 2)
    vi.mocked(ollama).mockClear()
    expect(await processMailCards()).toMatchObject({ modelCalls: 0 })
    expect(ollama).not.toHaveBeenCalled()

    const timestamp = new Date().setUTCHours(1, 0, 0, 0)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(timestamp + 60_000)
    try {
      await db().prepare('DELETE FROM ai_requests').run()
      await db()
        .prepare(
          `INSERT INTO ai_requests(created_at,purpose,provider,model,items,duration_ms,ok)
           SELECT ?,'extract','ollama','fixture-extraction',1,1,1 FROM generate_series(1,25)`,
        )
        .run(timestamp - 5000)
      await db().prepare("UPDATE work_items SET available_at=0 WHERE kind='card' AND ref=?").run(id)
      expect(await processMailCards()).toMatchObject({ modelCalls: 0 })
      expect(ollama).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })
})
