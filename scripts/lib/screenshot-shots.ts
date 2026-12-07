import type { Page } from 'playwright-core'

type OpenPage = (path: string) => Promise<void>
export type Shot = {
  page: string
  applicable?: (viewport: string) => string | null
  run: (context: { page: Page; open: OpenPage; mailId: number }) => Promise<void>
}

async function spotlight(page: Page, open: OpenPage, query?: string) {
  await open('/mail/inbox')
  await page.click('.nav-search')
  await page.waitForTimeout(900)
  if (query) {
    await page.keyboard.type(query)
    await page.waitForTimeout(1800)
  }
}

// These helpers follow the visible copy of each control across workspace layouts.
async function openVisibleMailFolder(page: Page, path: string, account: string) {
  const navigation = page.getByRole('button', { name: 'Open navigation and folders', exact: true })
  if (await navigation.isVisible()) await navigation.click()
  const folders = page.locator('[aria-label="Mail folders"]').filter({ visible: true })
  const section = folders.getByRole('region', { name: account, exact: true })
  const scope = (await section.count()) ? section : folders
  const folder = scope.locator('[data-folder-path]').filter({ hasText: path }).filter({ visible: true })
  await folder.waitFor({ state: 'visible' })
  await folder.scrollIntoViewIfNeeded()
  return folder
}

const fixtureEvent = {
  day: new Date().toISOString().slice(0, 7) + '-03',
  summary: 'Design review',
}
async function openVisibleCalendarEvent(page: Page, event: typeof fixtureEvent) {
  const chip = page.locator('.cal-chip').filter({ hasText: event.summary }).filter({ visible: true })
  if (await chip.count()) return chip
  await page.locator(`[data-day="${event.day}"] .cal-day-number`).click()
  const agenda = page.getByRole('region', { name: 'Day agenda', exact: true })
  const row = agenda.getByRole('button').filter({ hasText: event.summary })
  await row.waitFor({ state: 'visible' })
  return row
}

/**
 * The event map geocodes, loads the OpenStreetMap embed, then draws its tiles: about 3 s on a fresh
 * user. Wait for the tiles, but at most `timeout` in all, so a capture without network still finishes.
 */
async function waitForEventMap(page: Page, timeout = 10_000) {
  const until = Date.now() + timeout
  const left = () => Math.max(until - Date.now(), 1)
  try {
    const frame = page.locator('.event-map-frame iframe').filter({ visible: true }).first()
    await frame.waitFor({ state: 'attached', timeout: left() })
    const content = await (await frame.elementHandle({ timeout: left() }))?.contentFrame()
    await content?.waitForFunction(
      () => {
        const tiles = [...document.querySelectorAll('.leaflet-tile')]
        return tiles.length > 0 && tiles.every(tile => tile.classList.contains('leaflet-tile-loaded'))
      },
      undefined,
      { timeout: left() },
    )
  } catch {
    // No map for this event, or no network: photograph what is there.
  }
}

/** The card inbox shots need Cards; another shot may have saved Classic for the same user. */
async function openInbox(page: Page, open: OpenPage, path = '/mail/inbox') {
  await open(path)
  await chooseInboxView(page, 'Cards')
}

/** Narrow list headers show one toggle button instead of the Cards and Classic switch. */
async function chooseInboxView(page: Page, view: 'Cards' | 'Classic') {
  const choice = page
    .getByRole('group', { name: 'Inbox view' })
    .filter({ visible: true })
    .getByRole('button', { name: view })
  const toggle = page.getByRole('button', { name: `Switch to ${view}` }).filter({ visible: true })
  if ((await choice.count()) && (await choice.getAttribute('aria-pressed')) !== 'true') await choice.click()
  else if (!(await choice.count()) && (await toggle.count())) await toggle.click()
  else return
  await page.waitForTimeout(1200)
}

async function expandBundle(page: Page, name: string) {
  await page.locator('.inbox-bundle-toggle').filter({ hasText: name }).first().click()
  await page.waitForTimeout(900)
}

async function reviewToday(page: Page, open: OpenPage) {
  await openInbox(page, open)
  await page
    .getByRole('button', { name: /^Mark all done for / })
    .first()
    .click()
  await page.getByRole('dialog').waitFor({ state: 'visible' })
  await page.waitForTimeout(900)
}

/** Drags a finger from the left edge with CDP touch events, so the page sees real touches. */
async function edgeDrag(page: Page, to: number, release: boolean) {
  const session = await page.context().newCDPSession(page)
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number) =>
    session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x, y: 320 }],
    })
  await touch('touchStart', 6)
  for (let x = 20; x <= to; x += 20) {
    await touch('touchMove', x)
    await page.waitForTimeout(16)
  }
  if (release) await touch('touchEnd', to)
  await page.waitForTimeout(release ? 500 : 200)
}
const drawerOnly = (viewport: string) =>
  ['wide', 'desktop', 'laptop'].includes(viewport) ? 'The desktop layout has no navigation drawer' : null

/** Turns on MCP access and registers a ChatGPT-style client, as a connector does, then opens consent. */
async function openConsent(page: Page, open: OpenPage) {
  await open('/connect')
  const base = new URL(page.url()).origin
  const headers = { origin: base }
  await page.request.patch(`${base}/api/settings/mcp-access`, { data: { enabled: true }, headers })
  const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect'
  const client = (await (
    await page.request.post(`${base}/oauth/register`, {
      data: { client_name: 'ChatGPT', redirect_uris: [redirect] },
      headers,
    })
  ).json()) as { client_id: string }
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirect,
    response_type: 'code',
    code_challenge: 'x'.repeat(43),
    code_challenge_method: 'S256',
    state: 'fixture',
    scope: 'mail.read mail.write mail.send calendar.read calendar.write contacts.read contacts.write',
  })
  await open(`/oauth/consent?${query}`)
}

export const shots: Shot[] = [
  { page: 'mail', run: async ({ open, mailId }) => await open(`/mail/${mailId}`) },
  {
    page: 'mail-list',
    run: async ({ page, open, mailId }) => {
      await openInbox(page, open)
      // A fresh user (--mail-accounts=0) has no mailbox, so no list tools or counts.
      const tools = page.getByRole('button', { name: 'Filter by tag' }).or(page.getByText(/^\d+ messages/))
      if (!mailId && (await tools.count())) throw new Error('Mail list tools show without a mailbox')
    },
  },
  { page: 'inbox-cards', run: async ({ page, open }) => await openInbox(page, open) },
  {
    page: 'inbox-bundle',
    run: async ({ page, open }) => {
      await openInbox(page, open)
      await expandBundle(page, 'Purchases')
    },
  },
  {
    // The dense day four days back fills the first page and continues on the next.
    page: 'inbox-continued',
    run: async ({ page, open }) => {
      await openInbox(page, open)
      await page.getByRole('button', { name: 'Older messages' }).click()
      await page.waitForTimeout(1200)
    },
  },
  {
    page: 'inbox-tag-filter',
    run: async ({ page, open }) => {
      await openInbox(page, open)
      await page.getByRole('button', { name: 'Filter by tag' }).click()
      await page.waitForTimeout(400)
      await page.getByRole('menuitemcheckbox', { name: /Finance/ }).click()
      await page.waitForTimeout(1200)
    },
  },
  { page: 'inbox-triage', run: async ({ page, open }) => await reviewToday(page, open) },
  {
    // The fixture IMAP server does not exist, so every move fails and the dialog reports it.
    page: 'inbox-triage-result',
    run: async ({ page, open }) => {
      await reviewToday(page, open)
      await page
        .getByRole('dialog')
        .getByRole('button', { name: /^Archive \d/ })
        .click()
      await page
        .getByRole('dialog')
        .getByRole('button', { name: 'Close', exact: true })
        .last()
        .waitFor({ timeout: 30_000 })
      await page.waitForTimeout(600)
    },
  },
  {
    page: 'inbox-classic',
    run: async ({ page, open }) => {
      await openInbox(page, open)
      await chooseInboxView(page, 'Classic')
      await page.waitForTimeout(300)
    },
  },
  { page: 'calendar', run: async ({ open }) => await open('/calendar') },
  { page: 'contacts', run: async ({ open }) => await open('/contacts') },
  { page: 'files', run: async ({ open }) => await open('/mail/files') },
  { page: 'files-filtered', run: async ({ open }) => await open('/mail/files?kind=pdf&sort=largest') },
  {
    page: 'contact',
    run: async ({ page, open }) => {
      await open('/contacts')
      await page.click('[data-contact]:has-text("Ada Lovelace")')
      await page.waitForTimeout(1200)
    },
  },
  {
    page: 'contact-edit',
    run: async ({ page, open }) => {
      await open('/contacts')
      await page.click('[data-contact]:has-text("Ada Lovelace")')
      await page.waitForTimeout(800)
      await page.click('button:has-text("Edit")')
      await page.waitForTimeout(1200)
    },
  },
  {
    // Reloads an open contact's own address: it must render in place, without shifting.
    page: 'contact-reload',
    run: async ({ page, open }) => {
      await open('/contacts')
      await page.click('[data-contact]:has-text("Ada Lovelace")')
      await page.waitForTimeout(800)
      console.log('reload', page.url())
      await open(new URL(page.url()).pathname)
    },
  },
  {
    page: 'event-reload',
    run: async ({ page, open }) => {
      await open('/calendar')
      const event = await openVisibleCalendarEvent(page, fixtureEvent)
      const id = await event.getAttribute('data-event-id')
      if (!id) throw new Error('The fixture event has no ID')
      await event.click()
      await page.waitForTimeout(400)
      await page.getByRole('button', { name: 'Open event' }).click()
      await page.waitForURL(url => url.pathname === `/calendar/${encodeURIComponent(id)}`)
      const eventPath = new URL(page.url()).pathname
      console.log('reload', page.url())
      await open(eventPath)
      await page.getByRole('dialog').waitFor({ state: 'visible' })
      const title = page.getByRole('dialog').getByRole('textbox', { name: 'Title', exact: true })
      await title.waitFor()
      if ((await title.inputValue()) !== fixtureEvent.summary) throw new Error('Reload opened another event')
    },
  },
  { page: 'settings', run: async ({ open }) => await open('/settings/profile') },
  {
    page: 'system',
    run: ({ page, open }) => open('/settings/system').then(() => page.waitForTimeout(1500)),
  },
  { page: 'appearance', run: async ({ open }) => await open('/settings/appearance') },
  { page: 'security', run: async ({ open }) => await open('/settings/security') },
  { page: 'mail-settings', run: async ({ open }) => await open('/settings/mail') },
  { page: 'calendar-settings', run: async ({ open }) => await open('/settings/calendar') },
  { page: 'mcp-settings', run: async ({ open }) => await open('/settings/mcp') },
  { page: 'search-settings', run: async ({ open }) => await open('/settings/search') },
  { page: 'accounts', run: async ({ open }) => await open('/settings/accounts') },
  {
    page: 'accounts-add',
    run: async ({ page, open }) => {
      await open('/settings/accounts')
      await page.locator('.account-add').click()
      await page.waitForTimeout(300)
    },
  },
  {
    page: 'accounts-form',
    run: async ({ page, open }) => {
      await open('/settings/accounts')
      await page.locator('.account-add').click()
      await page.locator('[data-provider="icloud"]').click()
      await page.waitForTimeout(300)
    },
  },
  { page: 'users', run: async ({ open }) => await open('/settings/users') },
  { page: 'audit', run: async ({ open }) => await open('/settings/audit') },
  {
    page: 'login',
    run: async ({ page, open }) => {
      await page.context().clearCookies()
      await open('/login')
    },
  },
  {
    page: 'system-queue',
    run: async ({ page, open }) => {
      await open('/settings/system')
      await page.locator('#system-queue').scrollIntoViewIfNeeded()
      await page.waitForTimeout(400)
    },
  },
  {
    page: 'system-database',
    run: async ({ page, open }) => {
      await open('/settings/system')
      const panel = page.locator('[aria-labelledby="system-postgres"]')
      await panel.waitFor({ state: 'visible' })
      await panel.locator('summary').click()
      await panel.scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
    },
  },
  { page: 'about', run: ({ page, open }) => open('/settings/about').then(() => page.waitForTimeout(1500)) },
  { page: 'tags', run: async ({ open }) => await open('/settings/tags') },
  {
    // Keyboard reorder: Move down on the first tag, then the announced position.
    page: 'tag-priority',
    run: async ({ page, open }) => {
      await open('/settings/tags')
      await page
        .getByRole('button', { name: /^Move .* down$/ })
        .first()
        .focus()
      await page.keyboard.press('Enter')
      await page.waitForTimeout(1200)
    },
  },
  { page: 'ai-provider', run: async ({ open }) => await open('/settings/ai-provider') },
  {
    page: 'ai-tagging',
    run: async ({ page, open }) => {
      await open('/settings/ai')
      await page.getByRole('combobox', { name: 'Runs on', exact: true }).waitFor()
    },
  },
  {
    page: 'ai-search-rebuild',
    run: async ({ page, open }) => {
      await open('/settings/search')
      await page.getByRole('spinbutton', { name: 'Vector dimensions', exact: true }).fill('2048')
      await page.locator('.rebuild-warning').waitFor({ state: 'visible' })
      await page.locator('.rebuild-warning').scrollIntoViewIfNeeded()
    },
  },
  { page: 'connect', run: async ({ open }) => await open('/connect') },
  { page: 'oauth-consent', run: async ({ page, open }) => await openConsent(page, open) },
  {
    page: 'activity',
    run: async ({ page, open }) => {
      await open('/activity')
      // Mail actions and AI spend load after the page renders.
      await page.waitForTimeout(2000)
    },
  },
  {
    page: 'activity-feed',
    run: async ({ page, open }) => {
      await open('/activity')
      await page.waitForTimeout(2000)
      await page.locator('.run-list').first().scrollIntoViewIfNeeded()
    },
  },
  {
    page: 'spotlight-empty',
    run: async ({ page, open }) => {
      await open('/mail/inbox')
      await page.evaluate(() =>
        localStorage.setItem('postroom.recent-searches', JSON.stringify(['launch checklist', 'invoice'])),
      )
      await spotlight(page, open)
    },
  },
  { page: 'spotlight-results', run: async ({ page, open }) => await spotlight(page, open, 'review') },
  {
    page: 'mail-select',
    run: async ({ page, open }) => {
      await open('/mail/inbox')
      const rows = page.locator('.message-list-button')
      await rows.nth(0).click({ modifiers: ['Meta'] })
      await rows.nth(3).click({ modifiers: ['Shift'] })
      await page.click('.selection-menu')
      await page.waitForTimeout(500)
    },
  },
  {
    page: 'mail-context',
    run: async ({ page, open }) => {
      await open('/mail/inbox')
      const rows = page.locator('.message-list-button')
      await rows.nth(1).click({ modifiers: ['Meta'] })
      await rows.nth(2).click({ modifiers: ['Meta'] })
      await rows.nth(2).click({ button: 'right' })
      await page.waitForTimeout(500)
      await page.getByText('Move to', { exact: true }).hover()
      await page.waitForTimeout(500)
    },
  },
  {
    page: 'folder-context',
    run: async ({ page, open }) => {
      await open('/mail/inbox')
      // A right-click on empty list space must not open the (empty) mail menu.
      await page.locator('.mail-list-pane .pane-header').click({ button: 'right' })
      await page.waitForTimeout(300)
      if (await page.locator('[role="menu"]').count()) throw new Error('Mail menu opened outside a message')
      await page.keyboard.press('Escape')
      await (await openVisibleMailFolder(page, 'Projects', 'Personal')).click({ button: 'right' })
      await page.getByRole('menu').waitFor({ state: 'visible' })
      await page.waitForTimeout(500)
    },
  },
  {
    page: 'folder-new',
    run: async ({ page, open }) => {
      await open('/mail/inbox')
      await (await openVisibleMailFolder(page, 'Projects', 'Personal')).click({ button: 'right' })
      await page.getByRole('menu').waitFor({ state: 'visible' })
      await page.getByRole('menuitem', { name: 'New subfolder…', exact: true }).click()
      await page.getByRole('dialog').getByRole('textbox', { name: 'Name', exact: true }).fill('Invoices')
      await page.waitForTimeout(400)
    },
  },
  {
    // Phones: a long press on a folder in the navigation drawer opens the folder menu.
    page: 'folder-press',
    applicable: viewport =>
      ['desktop', 'laptop'].includes(viewport) ? 'Long press requires the navigation drawer' : null,
    run: async ({ page, open }) => {
      await open('/mail/inbox')
      const target = (await (await openVisibleMailFolder(page, 'Projects', 'Personal')).elementHandle())!
      const box = (await target.boundingBox())!
      const point = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
      const touch = { pointerType: 'touch', isPrimary: true, pointerId: 7, button: 0, ...point }
      await target.dispatchEvent('pointerdown', touch)
      await page.waitForTimeout(1000)
      await target.dispatchEvent('pointerup', touch)
      await page.waitForTimeout(400)
      if (!(await page.getByText('Rename…', { exact: true }).count())) {
        throw new Error('Long press did not open the folder menu')
      }
      await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click({ trial: true })
    },
  },
  {
    page: 'folder-delete',
    run: async ({ page, open }) => {
      await open('/mail/inbox')
      await (await openVisibleMailFolder(page, 'Projects', 'Personal')).click({ button: 'right' })
      await page.getByRole('menu').waitFor({ state: 'visible' })
      await page.getByRole('menuitem', { name: 'Delete…', exact: true }).click()
      await page.getByRole('dialog').waitFor({ state: 'visible' })
      await page.waitForTimeout(400)
    },
  },
  {
    page: 'calendar-peek',
    run: async ({ page, open }) => {
      await open('/calendar')
      await (await openVisibleCalendarEvent(page, fixtureEvent)).click()
      await page.getByRole('article', { name: 'Event', exact: true }).waitFor({ state: 'visible' })
      await page.getByRole('button', { name: 'Open event', exact: true }).click({ trial: true })
      await waitForEventMap(page)
      await page.waitForTimeout(900)
    },
  },
  {
    page: 'calendar-dialog',
    run: async ({ page, open }) => {
      await open('/calendar')
      await (await openVisibleCalendarEvent(page, fixtureEvent)).click()
      await page.waitForTimeout(400)
      await page.getByRole('button', { name: 'Open event' }).click()
      await page.getByRole('dialog').waitFor({ state: 'visible' })
      await waitForEventMap(page)
      await page.waitForTimeout(800)
    },
  },
  {
    page: 'calendar-new',
    run: async ({ page, open }) => {
      await open('/calendar')
      await page.getByRole('button', { name: 'New event', exact: true }).click()
      await page.waitForTimeout(800)
    },
  },
  {
    page: 'calendar-context',
    run: async ({ page, open }) => {
      await open('/calendar')
      await (await openVisibleCalendarEvent(page, fixtureEvent)).click({ button: 'right' })
      await page.getByRole('menu').waitFor({ state: 'visible' })
      await page.waitForTimeout(700)
    },
  },
  {
    page: 'calendar-week',
    run: async ({ page, open }) => {
      await open('/calendar')
      // Phones offer 3 days in place of Week.
      await page
        .getByRole('button', { name: /^(Week|3 days)$/ })
        .filter({ visible: true })
        .click()
      await page.waitForTimeout(900)
    },
  },
  {
    page: 'calendar-day',
    run: async ({ page, open }) => {
      await open('/calendar')
      await page.locator('.cal-day-number').nth(5).click()
      await page.getByRole('button', { name: 'Day', exact: true }).click()
      await page.waitForTimeout(900)
    },
  },
  { page: 'mail-drafts', run: async ({ open }) => await open('/mail/drafts') },
  { page: 'mail-outbox', run: async ({ open }) => await open('/mail/outbox') },
  { page: 'mail-missing', run: async ({ open }) => await open('/mail/999999999') },
  {
    page: 'mail-search-empty',
    run: async ({ page, open }) => {
      await open('/mail/inbox?q=zebra+quartz+nothing')
      await page.waitForTimeout(1500)
    },
  },
  {
    page: 'contacts-empty',
    run: async ({ page, open }) => {
      await open('/contacts')
      await page.getByRole('textbox', { name: 'Filter contacts', exact: true }).fill('Zebulon')
      await page.waitForTimeout(600)
    },
  },
  {
    page: 'contact-new',
    run: async ({ page, open }) => {
      await open('/contacts')
      await page.getByRole('button', { name: 'New contact', exact: true }).first().click()
      await page.getByRole('dialog').waitFor({ state: 'visible' })
      await page.waitForTimeout(600)
    },
  },
  { page: 'files-empty', run: async ({ open }) => await open('/mail/files?q=zebra') },
  {
    // The fixture has metadata only, so the preview shows its failure state.
    page: 'files-preview',
    run: async ({ page, open }) => {
      await open('/mail/files')
      await page.locator('button.file-name').filter({ hasText: 'pad-diagram.png' }).click()
      await page.getByRole('dialog').waitFor({ state: 'visible' })
      await page.waitForTimeout(1500)
    },
  },
  {
    page: 'shortcuts',
    applicable: viewport =>
      ['phone', 'narrow'].includes(viewport) ? 'Phones have no keyboard shortcuts' : null,
    run: async ({ page, open }) => {
      await open('/mail/inbox')
      // The shortcut only works once the workspace has hydrated and the list has rendered.
      await page.locator('.message-list-button').first().waitFor()
      await page.keyboard.press('Shift+?')
      await page.getByRole('dialog').waitFor({ state: 'visible' })
      await page.waitForTimeout(400)
    },
  },
  {
    page: 'compose',
    run: async ({ page, open }) => {
      // A fresh draft is entirely local; replying would try to fetch MIME from the fake IMAP host.
      await open('/mail/inbox')
      await page.getByRole('button', { name: 'Compose message', exact: true }).first().click()
      await page.waitForTimeout(2000)
    },
  },
  {
    page: 'mail-tags',
    applicable: viewport =>
      ['phone', 'narrow'].includes(viewport) ? null : 'Only phones edit reader tags in a sheet',
    run: async ({ page, open, mailId }) => {
      await open(`/mail/${mailId}`)
      await page.locator('.reader-tags-button').click()
      await page.getByRole('dialog', { name: 'Tags' }).waitFor({ state: 'visible' })
      await page.waitForTimeout(600)
    },
  },
  {
    // Phones slide the top bar and the list header away while the list scrolls down.
    page: 'inbox-scrolled',
    applicable: viewport =>
      ['phone', 'narrow'].includes(viewport) ? null : 'Only phones hide their bars on scroll',
    run: async ({ page, open }) => {
      await openInbox(page, open)
      await page.locator('.mail-list-pane .pane-scroll').evaluate(list => list.scrollBy(0, 600))
      await page.waitForTimeout(600)
      if (!(await page.locator('.chrome-hidden').count())) throw new Error('The phone bars did not hide')
    },
  },
  {
    page: 'drawer',
    applicable: drawerOnly,
    run: async ({ page, open }) => {
      await openInbox(page, open)
      await edgeDrag(page, 240, true)
      await page.getByRole('dialog', { name: 'Navigation' }).waitFor({ state: 'visible' })
    },
  },
  {
    // The Android shell adds Change server and Check for updates; fake its markers, not its plugins.
    page: 'drawer-android',
    applicable: drawerOnly,
    run: async ({ page, open }) => {
      await page.addInitScript(() => {
        Object.assign(window, {
          Capacitor: {
            getPlatform: () => 'android',
            isPluginAvailable: (name: string) => ['PostroomNative', 'PostroomUpdates'].includes(name),
            PluginHeaders: [{ name: 'PostroomNative', methods: [{ name: 'changeServer' }] }],
          },
        })
      })
      await openInbox(page, open)
      await page.getByRole('button', { name: 'Open navigation and folders' }).click()
      const menu = page.getByRole('dialog', { name: 'Navigation' })
      await menu.getByRole('button', { name: 'Check for updates' }).scrollIntoViewIfNeeded()
      await page.waitForTimeout(400)
    },
  },
  {
    page: 'drawer-drag',
    applicable: drawerOnly,
    run: async ({ page, open }) => {
      await openInbox(page, open)
      await edgeDrag(page, 160, false)
    },
  },
]
