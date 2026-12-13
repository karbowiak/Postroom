import { expect, test } from 'nsh/test'
import { openAt } from './helpers'

const openActivity = (width = 1440, height = 900) => openAt('./FixtureApp.tsx', 'id:job-1048', { width, height, host: { params: { initialPath: '/activity' } } })

test('renders the tiles and cards from fixture data', async () => {
  const app = await openActivity()
  await app.waitFor('text:$0.0061 today · 280 requests · 3 failed')
  const texts = app.texts()
  for (const label of ['Mail index', 'Semantic index', 'Groupware', 'Needs review', 'Recent runs', 'Mail actions', 'Background jobs', 'Queued work', 'RECENTLY FINISHED']) {
    expect(texts).toContain(label)
  }
  expect(texts).toContain('19')
  expect(texts).toContain('Semantic indexing')
  expect(texts).toContain('Running')
  expect(texts).toContain('Retrying')
  expect(texts).toContain('Attempt 3 of 3')
  // The counts cover the whole queue, not only the page it lists.
  expect(texts).toContain('59 done · 1 failed')
  // AI tagging (3 waiting, 1 running) and label mirroring (1 retrying) are in progress.
  expect(texts).toContain('5 in progress · 4 failed')
  for (const kind of ['AI tagging', 'Tag mirroring', 'Push notifications']) expect(texts).toContain(kind)
  // Mirroring cannot report its history: no done count is shown for it.
  expect(texts).toContain('1 retrying')
  expect(app.count('text:Retry 2 failed')).toBe(2)
})

test('the AI spend tile reads the 30-day summary and leaves unreported costs unavailable', async () => {
  const app = await openActivity()
  await app.waitFor('id:tile-ai')
  const texts = app.texts()
  expect(texts).toContain('AI spend · 30 days')
  expect(texts).toContain('$0.04')
  expect(texts).toContain('$0.0061 today · 280 requests · 3 failed')
  // Pressing it opens the Usage tab of Settings → AI, where the windows and models show the same summary.
  await app.press('id:tile-ai')
  await app.waitFor('id:ai-usage-month')
  const settings = app.texts()
  expect(settings).toContain('$0.0423')
  expect(settings).toContain('280 requests · 47,988 tokens · 3 failed')
  expect(settings).toContain('BY MODEL · 30 DAYS')
  // Local embeddings reported neither tokens nor cost; the remote search model reported no cost.
  expect(settings).toContain('— / —')
  expect(settings).toContain('342 / —')
  expect(app.count('text:—')).toBe(2)
})

test('recent runs show the mail sync details where recorded', async () => {
  const app = await openActivity()
  await app.waitFor('id:run-1044')
  const texts = app.texts()
  expect(texts).toContain('6 processed · New mail · 14 of 14 folders')
  expect(texts).toContain('Requested · 9 of 14 folders · Attempt 2 of 3')
  // A run without counts shows none (the DAV refreshes); a skipped run says so.
  await app.press('id:runs-more')
  await app.waitFor('id:run-1038')
  expect(app.texts()).toContain('Skipped')
  expect(app.texts()).toContain('Scheduled')
  // A DAV refresh is named by the service GET /api/queue reports for it.
  expect(app.texts()).toContain('Office calendars')
})

test('shows older runs a page at a time', async () => {
  const app = await openActivity()
  await app.waitFor('id:runs-more')
  // Older history is offered once every loaded run shows.
  expect(app.shows('id:runs-older')).toBe(false)
  await app.press('id:runs-more')
  await app.waitFor('id:runs-older')
  expect(app.shows('id:run-990')).toBe(false)
  await app.press('id:runs-older')
  await app.waitFor('id:run-990')
  // The second page was the last.
  await app.waitFor('id:runs-older', { state: 'gone' })
  expect(app.shows('id:run-1047')).toBe(true)
})

test('AI tagging retry asks to turn tagging on while it is off (409)', async () => {
  const app = await openActivity()
  await app.press('id:retry-classify')
  await app.waitFor('text:Turn on AI tagging in Settings to retry.')
  expect(app.shows('id:retry-classify')).toBe(true)
})

test('expands and collapses the recent runs and finished jobs', async () => {
  const app = await openActivity()
  await app.waitFor('id:runs-more')
  expect(app.shows('id:run-1035')).toBe(false)
  await app.press('id:runs-more')
  await app.waitFor('id:run-1035')
  await app.waitFor('text:Show fewer')
  await app.press('id:runs-more')
  await app.waitUntil(() => !app.shows('id:run-1035'))

  expect(app.shows('id:job-1034')).toBe(false)
  await app.press('id:jobs-more')
  await app.waitFor('id:job-1034')
})

test('Sync now queues mail sync and shows it in background jobs', async () => {
  const app = await openActivity()
  expect(app.shows('id:job-1049')).toBe(false)
  await app.press('id:sync-now')
  await app.waitFor('text:Synchronization requested')
  await app.waitFor('id:job-1049')
  // Groupware already had a queued refresh: the request shares it instead of adding another.
  await app.waitFor('id:job-1050')
  expect(app.shows('id:job-1051')).toBe(false)
})

test('retries failed semantic index work', async () => {
  const app = await openActivity()
  await app.press('id:retry-embed')
  await app.waitFor('text:2 chunks queued again')
  await app.waitFor('text:7 in progress · 2 failed')
})

test('undoes a mail action from the history', async () => {
  const app = await openActivity()
  await app.waitFor('text:Marked read')
  expect(app.count('label:Undo')).toBe(5)
  await app.press('label:Undo >> nth=0')
  await app.waitFor('text:Undone')
})

test('retries failed AI tagging when tagging is on', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:retry-classify', { width: 1440, height: 900, host: { params: { initialPath: '/activity', aiOn: true } } })
  await app.press('id:retry-classify')
  await app.waitFor('text:2 messages queued for AI tagging again')
  // The retried jobs wait again under AI tagging, and the button goes with the failures.
  await app.waitFor('text:5 waiting · 1 running')
  await app.waitFor('id:retry-classify', { state: 'gone' })
})

test('the Outbox card lists drafts waiting to send and opens one', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:activity-outbox', { width: 1440, height: 900, host: { params: { initialPath: '/activity', outbox: true } } })
  expect(app.shows('id:outbox-outbox-queued')).toBe(true)
  expect(app.shows('id:outbox-outbox-uncertain')).toBe(true)
  // A plain draft stays in Drafts.
  expect(app.shows('id:outbox-outbox-draft')).toBe(false)
  const texts = app.texts()
  expect(texts).toContain('Check delivery')
  expect(texts).toContain('Will not retry')
  expect(texts).toContain('Queued')
  // The subject opens the draft in the composer.
  await app.press('id:outbox-outbox-queued-open')
  await app.waitFor('id:composer')
})

test('the Outbox card stays hidden while nothing waits to send', async () => {
  const app = await openActivity()
  await app.waitFor('id:mail-actions')
  expect(app.shows('id:activity-outbox')).toBe(false)
})

test('Activity pads its column on phones', async () => {
  const app = await openActivity(390, 844)
  await app.waitFor('id:activity-tiles')
  const page = app.layout('id:activity-page')!
  const tiles = app.layout('id:activity-tiles')!
  expect(tiles.x - page.x).toBeGreaterThanOrEqual(14)
  expect(page.x + page.width - (tiles.x + tiles.width)).toBeGreaterThanOrEqual(14)
})
