// Settings fixture routes: unified connected accounts (/api/accounts*) and calendar/contacts
// configuration (/api/configuration/calendar).
import type { Schemas } from '../../api/client'
import { flattenAccounts } from '../../data/accounts'
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import type { SettingsContext } from './context'

type S = Schemas

export function davRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s, id, discovered, davLogin, allAccounts } = context
  const sec = (ms: number) => Math.floor(ms / 1000)

  const roots = (): S['AccountView'][] => [...store.mail.accounts, ...s().davAccounts, ...s().groups]
  const findById = (accountId: number): S['AccountView'] | undefined => allAccounts().find(a => a.id === accountId)
  const leafIds = (node: S['AccountView']): number[] =>
    node.children.length ? node.children.flatMap(leafIds) : (node.type === 'group' ? [] : [node.id])

  const insertAccount = (account: S['AccountView'], parentId: number | null | undefined, topLevel: 'mail' | 'dav' | 'group') => {
    if (parentId != null) {
      const parent = roots().find(a => a.id === parentId)
      if (!parent) throw new FixtureError(404, 'Group not found')
      account.parentId = parentId
      parent.children.push(account)
      return
    }
    if (topLevel === 'mail') store.mail.accounts.push(account)
    else if (topLevel === 'dav') s().davAccounts.push(account)
    else s().groups.push(account)
  }

  const refreshDefaultFlags = () => {
    store.calendar.calendars.forEach(c => { c.isDefault = c.id === s().groupware.defaultCalendar })
    store.contacts.books.forEach(b => { b.isDefault = b.id === s().groupware.defaultAddressBook })
  }

  const dropCollectionsFor = (accountIds: number[]) => {
    const droppedCal = store.calendar.calendars.filter(c => accountIds.includes(c.accountId)).map(c => c.id)
    const droppedBook = store.contacts.books.filter(b => accountIds.includes(b.accountId)).map(b => b.id)
    store.calendar.calendars = store.calendar.calendars.filter(c => !accountIds.includes(c.accountId))
    store.contacts.books = store.contacts.books.filter(b => !accountIds.includes(b.accountId))
    if (droppedCal.includes(s().groupware.defaultCalendar ?? -1)) s().groupware.defaultCalendar = null
    if (droppedBook.includes(s().groupware.defaultAddressBook ?? -1)) s().groupware.defaultAddressBook = null
    refreshDefaultFlags()
  }

  const addDiscoveredCollections = (kind: 'caldav' | 'carddav', owner: S['AccountView'], ncParent?: S['AccountView']) => {
    const synced = sec(store.now)
    for (const c of discovered(kind)) {
      const col: S['DavCollection'] = {
        id: id(),
        accountId: owner.id,
        accountLabel: owner.label,
        nextcloudAccountId: ncParent?.id ?? null,
        nextcloudAccountLabel: ncParent?.label ?? null,
        isDefault: false,
        name: c.name,
        color: c.color ?? null,
        writable: c.writable,
        lastSyncedAt: synced,
        lastError: null,
      }
      if (kind === 'caldav') store.calendar.calendars.push(col)
      else store.contacts.books.push(col)
    }
  }

  const nextAccountId = () => Math.max(0, ...flattenAccounts(roots()).map(a => a.id)) + 1

  const makeDavLeaf = (
    kind: 'caldav' | 'carddav',
    label: string,
    url: string,
    username: string,
    syncIntervalSeconds: number | null,
    parentId: number | null,
  ): S['AccountView'] => ({
    id: nextAccountId(),
    type: kind,
    label,
    email: null,
    parentId,
    provider: null,
    generation: 1,
    keywordMirroring: false,
    idleState: null,
    imap: null,
    smtp: null,
    folders: null,
    url,
    username,
    syncIntervalSeconds,
    lastAttemptAt: sec(store.now),
    lastSyncedAt: sec(store.now),
    lastError: null,
    children: [],
  })

  const createAccount = (body: S['AccountInput'], extra?: { provider?: string | null }): S['AccountView'] => {
    if (body.type === 'group') {
      const label = body.label.trim()
      if (!label) throw new FixtureError(422, 'Give the group a name.')
      const group: S['AccountView'] = {
        id: nextAccountId(), type: 'group', label, email: null, parentId: null, provider: extra?.provider ?? null, generation: 1,
        keywordMirroring: false, idleState: null, imap: null, smtp: null, folders: null, url: null, username: null,
        syncIntervalSeconds: null, lastAttemptAt: null, lastSyncedAt: null, lastError: null, children: [],
      }
      insertAccount(group, null, 'group')
      return group
    }

    if (body.type === 'mail') {
      const email = body.email.trim()
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new FixtureError(422, 'Enter the account’s email address.')
      if (!body.imap.password) throw new FixtureError(422, 'Enter the password or app password.')
      if (body.imap.password === 'wrong') throw new FixtureError(422, 'The server rejected the user name or password.')
      if (body.smtp?.password === 'wrong') throw new FixtureError(422, 'The outgoing server rejected the user name or password.')
      if (flattenAccounts(roots()).some(a => a.type === 'mail' && a.email === email)) {
        throw new FixtureError(409, 'That mail account is already connected.')
      }
      const accountId = nextAccountId()
      const account: S['AccountView'] = {
        id: accountId,
        type: 'mail',
        label: body.label.trim() || email.split('@')[1]!,
        email,
        parentId: body.parentId ?? null,
        provider: extra?.provider ?? 'imap',
        generation: 1,
        keywordMirroring: body.keywordMirroring ?? false,
        idleState: 'idle',
        imap: { host: body.imap.host.trim(), port: body.imap.port, security: body.imap.security, username: body.imap.username.trim() || email },
        smtp: body.smtp
          ? { host: body.smtp.host.trim(), port: body.smtp.port, security: body.smtp.security, username: body.smtp.username.trim() || email }
          : null,
        folders: body.folders ?? {},
        url: null,
        username: null,
        syncIntervalSeconds: body.syncIntervalSeconds ?? null,
        lastAttemptAt: sec(store.now),
        lastSyncedAt: sec(store.now),
        lastError: null,
        children: [],
      }
      s().imapPasswords[account.id] = body.imap.password
      if (body.smtp?.password) s().smtpPasswords[account.id] = body.smtp.password
      s().mirroring[account.id] = { mailAccountId: account.id, enabled: account.keywordMirroring, pending: 0, failed: 0, uncertain: 0, latestProblem: null }
      s().openpgp[account.id] = []
      if (s().compose.defaultAccount == null) s().compose.defaultAccount = account.id
      insertAccount(account, body.parentId, 'mail')
      return account
    }

    if (body.type === 'nextcloud') {
      const url = body.url.trim().replace(/\/remote\.php\/dav\/?$/, '').replace(/\/$/, '')
      davLogin({ url, username: body.username, password: body.password ?? '' })
      if (!body.label.trim()) throw new FixtureError(422, 'Give the account a name.')
      const nc: S['AccountView'] = {
        id: nextAccountId(), type: 'nextcloud', label: body.label.trim(), email: null, parentId: body.parentId ?? null, provider: extra?.provider ?? null,
        generation: 1, keywordMirroring: false, idleState: null, imap: null, smtp: null, folders: null,
        url, username: body.username.trim(), syncIntervalSeconds: body.syncIntervalSeconds ?? 900,
        lastAttemptAt: sec(store.now), lastSyncedAt: sec(store.now), lastError: null, children: [],
      }
      s().davLogins[nc.id] = { username: body.username.trim(), password: body.password ?? '' }
      for (const kind of ['caldav', 'carddav'] as const) {
        const child = makeDavLeaf(kind, nc.label, url + '/remote.php/dav', body.username.trim(), body.syncIntervalSeconds ?? 900, nc.id)
        s().davLogins[child.id] = { username: body.username.trim(), password: body.password ?? '' }
        nc.children.push(child)
        addDiscoveredCollections(kind, child, nc)
      }
      insertAccount(nc, body.parentId, 'dav')
      return nc
    }

    // caldav | carddav
    davLogin({ url: body.url, username: body.username, password: body.password ?? '' })
    if (!body.label.trim()) throw new FixtureError(422, 'Give the service a name.')
    const interval = body.syncIntervalSeconds ?? 900
    if (interval !== null && (interval < 60 || interval > 86_400)) throw new FixtureError(400, 'Refresh between once a minute and once a day.')
    const created = makeDavLeaf(body.type, body.label.trim(), body.url.trim(), body.username.trim(), interval, body.parentId ?? null)
    if (extra?.provider) created.provider = extra.provider
    s().davLogins[created.id] = { username: body.username.trim(), password: body.password ?? '' }
    addDiscoveredCollections(body.type, created)
    insertAccount(created, body.parentId, 'dav')
    return created
  }

  return {
    'GET /api/accounts': () => roots(),
    'POST /api/accounts': ({ body }) => createAccount(body),
    'PUT /api/accounts/{id}': ({ params, body }) => {
      const current = findById(params.id)
      if (!current) throw new FixtureError(404, 'Account not found')
      if (body.type !== current.type) throw new FixtureError(400, 'Account type cannot change.')

      if (body.type === 'group') {
        if (!body.label.trim()) throw new FixtureError(422, 'Give the group a name.')
        current.label = body.label.trim()
        current.generation++
        return current
      }

      if (body.type === 'mail') {
        const email = body.email.trim()
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new FixtureError(422, 'Enter the account’s email address.')
        if ('password' in body.imap && body.imap.password === null) throw new FixtureError(400, 'Omit the password to keep the saved one.')
        if (body.smtp && 'password' in body.smtp && body.smtp.password === null) throw new FixtureError(400, 'Omit the password to keep the saved one.')
        const imapChanged = !current.imap || body.imap.host.trim() !== current.imap.host || body.imap.port !== current.imap.port
          || body.imap.security !== current.imap.security || (body.imap.username.trim() || email) !== current.imap.username
        if (imapChanged && !body.imap.password) throw new FixtureError(422, 'Enter the password to change the incoming server or username.')
        const imapPass = body.imap.password || s().imapPasswords[current.id] || ''
        if (!imapPass) throw new FixtureError(422, 'Enter the password or app password.')
        if (imapPass === 'wrong') throw new FixtureError(422, 'The server rejected the user name or password.')
        if (body.smtp) {
          const smtpUser = body.smtp.username.trim() || email
          const smtpChanged = !current.smtp || body.smtp.host.trim() !== current.smtp.host || body.smtp.port !== current.smtp.port
            || body.smtp.security !== current.smtp.security || smtpUser !== current.smtp.username
          if (smtpChanged && !body.smtp.password) throw new FixtureError(422, 'Enter the password to change the outgoing server or username.')
          if (body.smtp.password === 'wrong') throw new FixtureError(422, 'The outgoing server rejected the user name or password.')
        }
        s().imapPasswords[current.id] = imapPass
        if (body.smtp?.password) s().smtpPasswords[current.id] = body.smtp.password
        current.label = body.label.trim() || current.label
        current.email = email
        current.keywordMirroring = body.keywordMirroring ?? current.keywordMirroring
        current.syncIntervalSeconds = body.syncIntervalSeconds ?? current.syncIntervalSeconds
        current.imap = { host: body.imap.host.trim(), port: body.imap.port, security: body.imap.security, username: body.imap.username.trim() || email }
        current.smtp = body.smtp
          ? { host: body.smtp.host.trim(), port: body.smtp.port, security: body.smtp.security, username: body.smtp.username.trim() || email }
          : null
        current.folders = body.folders ?? current.folders
        current.generation++
        return current
      }

      const interval = body.syncIntervalSeconds ?? null
      if (interval !== null && (interval < 60 || interval > 86_400)) throw new FixtureError(400, 'Refresh between once a minute and once a day.')
      const rawUrl = body.url.trim()
      const url = body.type === 'nextcloud' ? rawUrl.replace(/\/remote\.php\/dav\/?$/, '').replace(/\/$/, '') : rawUrl
      const username = body.username.trim()
      if (!body.label.trim()) throw new FixtureError(400, 'Give the account a name.')
      const saved = s().davLogins[current.id]
      const changed = url !== (current.url ?? '') || username !== (current.username ?? '')
      const password = body.password || (changed ? '' : saved?.password ?? '')
      if (!password) throw new FixtureError(400, 'Enter the password for the new server or username.')
      davLogin({ url, username, password })
      s().davLogins[current.id] = { username, password }
      current.label = body.label.trim()
      current.url = url
      current.username = username
      current.syncIntervalSeconds = interval
      current.lastAttemptAt = sec(store.now)
      current.lastError = null
      current.generation++
      if (body.type === 'nextcloud') {
        for (const child of current.children) {
          child.label = current.label
          child.url = url + '/remote.php/dav'
          child.username = username
          child.syncIntervalSeconds = interval
          child.generation++
          s().davLogins[child.id] = { username, password }
        }
      }
      store.calendar.calendars.filter(c => c.accountId === current.id || current.children.some(ch => ch.id === c.accountId)).forEach(c => {
        if (current.type === 'nextcloud') c.nextcloudAccountLabel = current.label
        c.accountLabel = current.label
      })
      store.contacts.books.filter(b => b.accountId === current.id || current.children.some(ch => ch.id === b.accountId)).forEach(b => {
        if (current.type === 'nextcloud') b.nextcloudAccountLabel = current.label
        b.accountLabel = current.label
      })
      return current
    },
    'DELETE /api/accounts/{id}': ({ params }) => {
      const target = findById(params.id)
      if (!target) throw new FixtureError(404, 'Account not found')
      const ids = leafIds(target)
      dropCollectionsFor(ids)
      store.mail.accounts = store.mail.accounts.filter(a => a.id !== params.id && !ids.includes(a.id))
      s().davAccounts = s().davAccounts.filter(a => a.id !== params.id && !ids.includes(a.id))
      s().groups = s().groups.filter(g => g.id !== params.id)
      for (const root of roots()) root.children = root.children.filter(c => c.id !== params.id && !ids.includes(c.id))
      store.mail.folders = store.mail.folders.filter(f => !ids.includes(f.accountId))
      for (const m of store.mail.messages) m.placements = m.placements.filter(p => !ids.includes(p.accountId))
      store.mail.messages = store.mail.messages.filter(m => m.placements.length > 0)
      if (ids.includes(s().compose.defaultAccount ?? -1)) {
        const remainingMail = allAccounts().find(a => a.type === 'mail')
        s().compose.defaultAccount = remainingMail?.id ?? null
      }
      return { id: params.id }
    },
    'POST /api/accounts/{id}/test': ({ params }) => {
      const target = findById(params.id)
      if (!target) throw new FixtureError(404, 'Account not found')
      return { tested: leafIds(target) }
    },
    'POST /api/accounts/{id}/sync': ({ params }) => {
      const target = findById(params.id)
      if (!target) throw new FixtureError(404, 'Account not found')
      const ids = leafIds(target)
      return { accountIds: ids, jobIds: ids.map(i => store.activity.nextJob + i) }
    },
    'GET /api/configuration/calendar': () => s().groupware,
    'PATCH /api/configuration/calendar': ({ body }) => {
      const syncIntervalMinutes = body.syncIntervalMinutes ?? s().groupware.syncIntervalMinutes
      if (syncIntervalMinutes < 0 || syncIntervalMinutes > 1440) throw new FixtureError(422, 'Sync at most once a day, or choose manual refresh.')
      const defaultCalendar = 'defaultCalendar' in body ? body.defaultCalendar : s().groupware.defaultCalendar
      const defaultAddressBook = 'defaultAddressBook' in body ? body.defaultAddressBook : s().groupware.defaultAddressBook
      if (defaultCalendar != null && !store.calendar.calendars.some(c => c.id === defaultCalendar && c.writable)) {
        throw new FixtureError(422, 'Choose a calendar you can write to.')
      }
      if (defaultAddressBook != null && !store.contacts.books.some(c => c.id === defaultAddressBook && c.writable)) {
        throw new FixtureError(422, 'Choose an address book you can write to.')
      }
      for (const offsets of [body.defaultAlerts, body.defaultAllDayAlerts]) {
        if (offsets && (offsets.length > 16 || offsets.some(offset => Math.abs(offset) > 366 * 86400))) {
          throw new FixtureError(400, 'Default alerts are up to 16 offsets, each within a year of the event.')
        }
      }
      s().groupware = {
        defaultCalendar: defaultCalendar ?? null,
        defaultAddressBook: defaultAddressBook ?? null,
        eventMaps: body.eventMaps ?? s().groupware.eventMaps,
        syncIntervalMinutes,
        timeZone: 'timeZone' in body ? body.timeZone ?? null : s().groupware.timeZone,
        defaultAlerts: body.defaultAlerts ?? s().groupware.defaultAlerts,
        defaultAllDayAlerts: body.defaultAllDayAlerts ?? s().groupware.defaultAllDayAlerts,
      }
      refreshDefaultFlags()
      return s().groupware
    },
  }
}
