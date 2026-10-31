import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { authDb, credentials, digest, registerAccount, saveCredentials } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'

// Only this disposable tenant is changed. No SMTP sends or remote DAV writes.
const base = process.env.POSTROOM_TEST_URL || 'http://localhost:3010'
const account = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: `connections-${randomUUID()}@example.test`,
  password: 'fixture-mail-password',
})
const token = randomUUID()
authDb()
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
try {
  const login = await fetch(base + '/login').then(response => response.text())
  assert.ok(login.includes('Mail server') && login.includes('name="server"'), 'Login renders a server field')
  const mail = await request('/api/settings/connections').then(response => response.json())
  assert.equal(mail.mail.host, 'mail.example.test')
  assert.ok(!JSON.stringify(mail).includes('fixture-mail-password'))
  const smtp = await request('/api/settings/connections', 'PUT', {
    host: 'smtp.example.test',
    port: 1587,
    security: 'starttls',
    useMailCredentials: false,
    user: 'fixture-smtp',
    password: 'fixture-smtp-password',
  })
  assert.equal(smtp.status, 200)
  const outgoing = await smtp.json()
  assert.equal(outgoing.smtp.host, 'smtp.example.test')
  assert.equal(outgoing.smtp.port, 1587)
  assert.ok(!JSON.stringify(outgoing).includes('fixture-smtp-password'))
  saveCredentials(account.id, {
    ...credentials(account.id),
    groupware: {
      provider: 'generic',
      caldav: { url: 'https://calendar.example.test/dav', user: 'fixture', password: 'fixture-dav-password' },
      carddav: null,
    },
  })
  const groupware = await request('/api/settings/groupware').then(response => response.json())
  assert.equal(groupware.provider, 'generic')
  assert.equal(groupware.features.sharing, false)
  assert.equal(groupware.carddav, null)
  assert.ok(!JSON.stringify(groupware).includes('fixture-dav-password'))
  const destinations = withAccount(account.id, () => {
    const add = (kind: string, name: string) =>
      Number(
        db()
          .prepare('INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?)')
          .run(kind, `https://fixture.invalid/${kind}/${name}/`, name).lastInsertRowid,
      )
    add('calendar', 'Alpha')
    add('contacts', 'Alpha')
    return { calendar: add('calendar', 'Preferred'), book: add('contacts', 'Preferred') }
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
    (await request('/api/calendar/calendars').then(response => response.json())).calendars[0].id,
    destinations.calendar,
  )
  assert.equal(
    (await request('/api/contacts/address-books').then(response => response.json())).addressBooks[0].id,
    destinations.book,
  )
  assert.equal(
    (await request('/api/status').then(response => response.json())).schedules.groupware,
    'Every 15 minutes',
  )
  const privateTest = await request('/api/settings/groupware/test', 'POST', {
    provider: 'generic',
    caldav: { url: 'http://169.254.169.254/dav', user: 'fixture', password: 'fixture' },
    carddav: null,
  })
  assert.equal(privateTest.status, 400, 'Private-network discovery is rejected')
  assert.equal(
    (await request('/api/settings/groupware', 'DELETE', undefined, 'https://untrusted.example.test')).status,
    403,
    'Cross-origin disconnect is rejected',
  )
  assert.equal((await request('/api/settings/groupware', 'DELETE')).status, 200)
  assert.equal((await request('/api/settings/groupware').then(response => response.json())).configured, false)
  console.log(
    JSON.stringify({
      login: 'server field rendered',
      smtp: 'independent encrypted configuration',
      groupware: 'generic provider settings and disconnect verified',
      preferences: 'defaults persisted, create pickers prefer saved destinations, custom schedule reported',
      security: 'secrets masked, private-network and cross-origin requests denied',
      liveDataWrites: 'none',
    }),
  )
} finally {
  withAccount(account.id, () => db().close())
  authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  for (const path of [
    account.database_path,
    account.database_path + '-wal',
    account.database_path + '-shm',
  ]) {
    rmSync(path, { force: true })
  }
}
