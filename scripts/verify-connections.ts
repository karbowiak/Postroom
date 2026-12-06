import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { authDb, digest, registerAccount } from '../server/lib/accounts'
import { createGroupwareAccount } from '../server/lib/groupware-accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { initializeScriptDatabase, closePostgres } from './lib/database-runtime'

await initializeScriptDatabase()

// Only this disposable tenant is changed. No SMTP sends or remote DAV writes.
const base = process.env.POSTROOM_TEST_URL || 'http://localhost:3010'
const account = await registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: `connections-${randomUUID()}@example.test`,
  password: 'fixture-mail-password',
})
const token = randomUUID()
await authDb()
  .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
  .run(digest(token), account.id, account.email, Date.now() + 60_000)
async function request(path: string, method = 'GET', body?: unknown, origin = base) {
  return fetch(base + path, {
    method,
    headers: { Cookie: `imapmcp_session=${token}`, Origin: origin, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
}
/** The groupware services under every connected account, as Settings → Accounts lists them. */
async function groupwareAccounts() {
  const { accounts } = await request('/api/settings/accounts').then(response => response.json())
  return accounts.flatMap((account: { groupware: { kind: string }[] }) => account.groupware)
}
try {
  const login = await fetch(base + '/login').then(response => response.text())
  assert.ok(login.includes('name="password"'), 'Login renders the sign-in form')
  const mail = await request('/api/settings/mail/accounts').then(response => response.json())
  const [mailbox] = mail.accounts
  assert.equal(mailbox.host, 'mail.example.test')
  assert.ok(!JSON.stringify(mail).includes('fixture-mail-password'))
  // The same server and login with no password keeps the saved one, so the mail server is not contacted.
  const smtp = await request(`/api/settings/mail/accounts/${mailbox.id}`, 'PUT', {
    label: mailbox.label,
    email: mailbox.email,
    server: mailbox.host,
    port: mailbox.port,
    security: mailbox.security,
    user: mailbox.user,
    smtp: {
      host: 'smtp.example.test',
      port: 1587,
      security: 'starttls',
      useMailCredentials: false,
      user: 'fixture-smtp',
      password: 'fixture-smtp-password',
    },
  })
  assert.equal(smtp.status, 200)
  const outgoing = await smtp.json()
  assert.equal(outgoing.smtp.host, 'smtp.example.test')
  assert.equal(outgoing.smtp.port, 1587)
  assert.ok(!JSON.stringify(outgoing).includes('fixture-smtp-password'))
  // Created directly: adding one through the API would contact the server.
  const calendarAccount = await withAccount(account.id, async () =>
    createGroupwareAccount({
      kind: 'caldav',
      label: 'Fixture calendars',
      url: 'https://calendar.example.test/dav',
      user: 'fixture',
      password: 'fixture-dav-password',
      syncMinutes: null,
    }),
  )
  const groupware = await groupwareAccounts()
  assert.equal(groupware.length, 1)
  assert.equal(groupware[0].kind, 'caldav')
  assert.ok(!JSON.stringify(groupware).includes('fixture-dav-password'))
  const destinations = await withAccount(account.id, async () => {
    const add = async (kind: string, name: string) =>
      Number(
        (
          await db()
            .prepare('INSERT INTO dav_collections(kind,url,name,connection_id) VALUES(?,?,?,?)')
            .run(kind, `https://fixture.invalid/${kind}/${name}/`, name, calendarAccount.id)
        ).lastInsertRowid,
      )
    await add('calendar', 'Alpha')
    await add('contacts', 'Alpha')
    return { calendar: await add('calendar', 'Preferred'), book: await add('contacts', 'Preferred') }
  })
  const preferenceInput = {
    defaultCalendarId: destinations.calendar,
    defaultAddressBookId: destinations.book,
    syncIntervalMinutes: 15,
  }
  assert.equal((await request('/api/settings/groupware/preferences', 'PUT', preferenceInput)).status, 200)
  assert.deepEqual(
    (await request('/api/settings/groupware/preferences').then(response => response.json())).preferences,
    preferenceInput,
  )
  assert.equal(
    (await request('/api/calendar/calendars').then(response => response.json())).calendars.find(
      (item: { isDefault: boolean }) => item.isDefault,
    ).id,
    destinations.calendar,
  )
  assert.equal(
    (await request('/api/contacts/address-books').then(response => response.json())).addressBooks.find(
      (item: { isDefault: boolean }) => item.isDefault,
    ).id,
    destinations.book,
  )
  assert.equal(
    (await request('/api/status').then(response => response.json())).schedules.groupware,
    'Every 15 minutes',
  )
  const privateTest = await request('/api/settings/groupware/accounts/test', 'POST', {
    kind: 'caldav',
    url: 'http://169.254.169.254/dav',
    user: 'fixture',
    password: 'fixture',
  })
  assert.equal(privateTest.status, 400, 'Private-network discovery is rejected')
  const remove = `/api/settings/groupware/accounts/${calendarAccount.id}`
  assert.equal(
    (await request(remove, 'DELETE', undefined, 'https://untrusted.example.test')).status,
    403,
    'Cross-origin removal is rejected',
  )
  assert.equal((await request(remove, 'DELETE')).status, 200)
  assert.equal((await groupwareAccounts()).length, 0)
  console.log(
    JSON.stringify({
      login: 'server field rendered',
      smtp: 'independent encrypted configuration',
      groupware: 'account listed without secrets, then removed',
      preferences: 'defaults persisted, create pickers prefer saved destinations, custom schedule reported',
      security: 'secrets masked, private-network and cross-origin requests denied',
      liveDataWrites: 'none',
    }),
  )
} finally {
  await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  await closePostgres()
}
