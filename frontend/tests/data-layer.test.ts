import { expect, test } from 'nsh/test'
import { connect } from '../connect'
import { mailActionProblem, waitForMailAction } from '../data/mailActions'
import { fixtureNow } from '../fixtures/clock'
import { createFixtureStore } from '../fixtures/store'

test('a fixture connection pins the clock and loads the fixture backend on demand', async () => {
  const connection = connect({ mode: 'fixtures', latency: 5 })
  expect(connection.mode).toBe('fixtures')
  expect(connection.now!()).toBe(fixtureNow)
  expect(connection.liveUrl).toBeUndefined()
  expect((await connection.api.get('/api/folders')).length > 0).toBe(true)
})

test('an API connection has no fixture stand-ins and a live URL', () => {
  const connection = connect({ mode: 'api', baseUrl: 'https://postroom.example' })
  expect(connection.mode).toBe('api')
  expect((connection.liveUrl as () => string)()).toBe('wss://postroom.example/live')
  expect(connection.now).toBeUndefined()
})

test('the live URL follows a server entered after connecting', () => {
  let server = ''
  const connection = connect({ mode: 'api', get baseUrl() { return server }, native: true })
  server = 'http://127.0.0.1:4173'
  expect((connection.liveUrl as () => string)()).toBe('ws://127.0.0.1:4173/live')
  server = 'https://mail.example.test'
  expect((connection.liveUrl as () => string)()).toBe('wss://mail.example.test/live')
})

test('says what went wrong for each action state', () => {
  expect(mailActionProblem({ state: 'done', failures: [], error: null })).toBeNull()
  expect(mailActionProblem({ state: 'running', failures: [], error: null })).toBeNull()
  expect(mailActionProblem({ state: 'partial', failures: [{ placementId: 1, status: 'failed', error: 'Refused' }, { placementId: 2, status: 'failed', error: 'Refused' }], error: null }))
    .toEqual({ title: '2 messages did not change', description: 'Refused' })
  expect(mailActionProblem({ state: 'failed', failures: [], error: 'Mailbox locked' })).toEqual({ title: 'The action did not finish', description: 'Mailbox locked' })
  expect(mailActionProblem({ state: 'uncertain', failures: [], error: null })?.description).toBe('Check the folder before trying again.')
})

test('reads a running action until it ends, or gives up', async () => {
  const states = ['running', 'running', 'done'] as const
  let reads = 0
  const waits: number[] = []
  const sleep = async (ms: number) => { waits.push(ms) }
  const finished = await waitForMailAction(async () => ({ state: states[reads++]! }), { interval: 100, sleep })
  expect(finished).toEqual({ state: 'done' })
  expect(waits).toEqual([100, 150, 225])
  const never = await waitForMailAction(async () => ({ state: 'running' as const }), { interval: 1, timeout: 20 })
  expect(never).toBeNull()
})

test('the fixture backend can answer a mail action as still running', async () => {
  const store = createFixtureStore(undefined, { cards: false })
  store.mail.actionOutcome = { state: 'running', polls: 2 }
  const { api } = connect({ mode: 'fixtures', store })
  const started = await api.post('/api/actions', { body: { action: 'archive', placementIds: [2], requestId: '00000000-0000-4000-8000-000000000001' } })
  expect(started.state).toBe('running')
  expect((await api.get('/api/messages/{id}', { params: { id: 2 } })).placements[0]!.folder).toBe('INBOX')
  expect((await api.get('/api/actions/{id}', { params: { id: started.id } })).state).toBe('running')
  const done = await api.get('/api/actions/{id}', { params: { id: started.id } })
  expect(done.state).toBe('done')
  expect(done.changes.length).toBe(1)
  expect((await api.get('/api/messages/{id}', { params: { id: 2 } })).placements[0]!.folder).toBe('Archive')
})

test('the fixture queue pages its jobs, keeps sync history apart and names each sync service', async () => {
  const { api } = connect({ mode: 'fixtures', store: createFixtureStore() })
  const all = await api.get('/api/queue')
  expect(all.jobs.length).toBe(50)
  expect(all.jobs[0]!.id).toBe(1048)
  expect(all.nextBeforeId).toBe(all.jobs.at(-1)!.id)
  // Every job carries its queue times; sync jobs name their service.
  expect(all.jobs.every(job => typeof job.createdAt === 'string')).toBe(true)
  expect(all.jobs.find(job => job.id === 1039)!.service).toEqual({ id: 13, kind: 'caldav', label: 'Office calendars' })
  expect(all.jobs.find(job => job.id === 1044)!.service?.kind).toBe('imap')
  expect(all.jobs.find(job => job.id === 1048)!.service ?? null).toBeNull()

  const sync = await api.get('/api/queue', { query: { scope: 'sync' } })
  expect(sync.jobs.every(job => job.kind.startsWith('sync_'))).toBe(true)
  // The counts cover the whole queue, whatever the page or scope.
  expect(sync.counts).toEqual(all.counts)
  const older = await api.get('/api/queue', { query: { scope: 'sync', beforeId: sync.nextBeforeId! } })
  expect(older.jobs.length > 0).toBe(true)
  expect(older.jobs.every(job => job.id < sync.nextBeforeId!)).toBe(true)
  expect(older.nextBeforeId).toBeNull()

  const small = await api.get('/api/queue', { query: { limit: 2 } })
  expect(small.jobs.map(job => job.id)).toEqual([1048, 1047])
  expect(small.nextBeforeId).toBe(1047)
  let status = 0
  await api.get('/api/queue', { query: { limit: 51 } }).catch((error: { status: number }) => { status = error.status })
  expect(status).toBe(400)
})

test('the status counts Drafts and Outbox as their unfiltered lists do', async () => {
  const store = createFixtureStore(undefined, { cards: false })
  const { api } = connect({ mode: 'fixtures', store })
  const counts = async () => (await api.get('/api/status')).mail.queues
  const totals = async () => ({
    drafts: (await api.get('/api/mail-queue', { query: { queue: 'drafts' } })).total,
    outbox: (await api.get('/api/mail-queue', { query: { queue: 'outbox' } })).total,
  })
  expect(await counts()).toEqual(await totals())
  const draft = await api.post('/api/drafts', { body: { mode: 'new' } })
  expect((await counts()).drafts).toBe((await totals()).drafts)
  await api.put('/api/drafts/{id}', { params: { id: draft.id }, body: { revision: draft.revision, to: ['sam@example.test'], cc: [], bcc: [], references: [], subject: 'Synthetic', text: '', attachmentIds: [] } })
  const saved = await api.get('/api/drafts/{id}', { params: { id: draft.id } })
  await api.post('/api/drafts/{id}/send', { params: { id: draft.id }, body: { revision: saved.revision } })
  expect(await counts()).toEqual(await totals())
  expect((await counts()).outbox).toBe(1)
})

test('one preset submission connects the mailbox and its calendars and contacts', async () => {
  const store = createFixtureStore()
  const { api } = connect({ mode: 'fixtures', store })
  const presets = await api.get('/api/accounts/presets')
  expect(presets.map(preset => preset.provider)).toEqual(['icloud', 'fastmail', 'gmail', 'yahoo'])
  expect(presets.find(preset => preset.provider === 'gmail')!.services).toEqual(['mail'])
  const before = (await api.get('/api/calendars')).length
  const group = await api.post('/api/accounts/presets', {
    body: { provider: 'fastmail', label: '', email: 'sam@fastmail.example', password: 'synthetic-app-password', services: ['mail', 'calendars'] },
  })
  expect(group.label).toBe('Fastmail')
  expect(group.children.map(service => [service.type, service.label])).toEqual([['mail', 'Fastmail'], ['caldav', 'Fastmail calendars']])
  const mailService = group.children.find(service => service.type === 'mail')!
  expect(mailService.imap?.host).toBe('imap.fastmail.com')
  expect(mailService.smtp?.host).toBe('smtp.fastmail.com')
  expect((await api.get('/api/calendars')).length).toBeGreaterThan(before)
  // A service the preset lacks, or a failed verification, saves nothing.
  let status = 0
  await api.post('/api/accounts/presets', { body: { provider: 'gmail', label: '', email: 'sam@gmail.example', password: 'synthetic', services: ['calendars'] } })
    .catch((error: { status: number }) => { status = error.status })
  expect(status).toBe(400)
  status = 0
  await api.post('/api/accounts/presets', { body: { provider: 'icloud', label: '', email: 'sam@icloud.example', password: 'wrong', services: ['mail', 'contacts'] } })
    .catch((error: { status: number }) => { status = error.status })
  expect(status).toBe(400)
  const allAccounts = (await api.get('/api/accounts')).flatMap(a => [a, ...a.children])
  expect(allAccounts.some(row => row.email === 'sam@icloud.example')).toBe(false)
})
