import { createError } from 'h3'
import { db, transaction } from './db'
import { z } from 'zod'
import { groupwareAccountSummaries, removeGroupwareAccount, testGroupwareAccount } from './connections'
import {
  prepareMailAccount,
  startSavedMailAccount,
  mailAccountSummaries,
  removeMailAccount,
} from './mail-account-settings'
import { createMailAccount } from './mail-accounts'
import { createGroupwareAccount } from './groupware-accounts'
import { clearDavCache } from './dav'
import { publishEvent } from './events'
import { createConnectedAccount, getConnectedAccount, type ConnectedRow } from './connected-account-store'
import { connectedProviders, type ConnectedAccountView } from '../../shared/connected-accounts'

/**
 * A provider login a user added, with the services it provides underneath: mail accounts and
 * groupware accounts point at it. Settings → Accounts shows one card per connected account.
 */

/** Every connected account with its mail and its calendars and contacts, for Settings → Accounts. */
export async function connectedAccountViews(): Promise<ConnectedAccountView[]> {
  const [rows, mail, groupware, links] = await Promise.all([
    db()
      .prepare('SELECT id,provider,label,position,created_at FROM connected_accounts ORDER BY position,id')
      .all<ConnectedRow>(),
    mailAccountSummaries(),
    groupwareAccountSummaries(),
    db()
      .prepare(
        `SELECT 'mail' AS kind,id,connected_account_id AS parent FROM mail_accounts
        UNION ALL SELECT 'groupware',id,connected_account_id FROM groupware_accounts`,
      )
      .all<{ kind: 'mail' | 'groupware'; id: number; parent: number }>(),
  ])
  const parentOf = (kind: 'mail' | 'groupware', id: number) =>
    links.find(link => link.kind === kind && link.id === id)?.parent
  return rows.map(row => {
    const ownMail = mail.filter(item => parentOf('mail', item.id) === row.id)
    const ownGroupware = groupware.filter(item => parentOf('groupware', item.id) === row.id)
    return {
      id: row.id,
      provider: row.provider,
      label:
        row.label ||
        ownMail[0]?.label ||
        ownMail[0]?.email ||
        ownGroupware[0]?.label ||
        connectedProviders[row.provider]?.label ||
        'Account',
      mail: ownMail,
      groupware: ownGroupware,
    }
  })
}
export async function renameConnectedAccount(id: number, label: string) {
  await getConnectedAccount(id)
  await db()
    .prepare('UPDATE connected_accounts SET label=?,updated_at=? WHERE id=?')
    .run(label, Date.now(), id)
  await publishEvent('settings', { section: 'accounts' })
}
/**
 * Files a mail or groupware service under another connected account, e.g. a Nextcloud calendar that
 * belongs with the mailbox of the same login. An account left without services is removed.
 */
export async function moveService(kind: 'mail' | 'groupware', serviceId: number, connectedAccountId: number) {
  await getConnectedAccount(connectedAccountId)
  const table = kind === 'mail' ? 'mail_accounts' : 'groupware_accounts'
  await transaction(async () => {
    const service = await db()
      .prepare(`SELECT connected_account_id AS parent FROM ${table} WHERE id=?`)
      .get<{ parent: number }>(serviceId)
    if (!service) throw createError({ statusCode: 404, message: 'That service no longer exists.' })
    if (service.parent === connectedAccountId) return
    await db()
      .prepare(`UPDATE ${table} SET connected_account_id=? WHERE id=?`)
      .run(connectedAccountId, serviceId)
    await db()
      .prepare(
        `DELETE FROM connected_accounts c WHERE id=? AND NOT EXISTS(SELECT 1 FROM mail_accounts WHERE connected_account_id=c.id)
          AND NOT EXISTS(SELECT 1 FROM groupware_accounts WHERE connected_account_id=c.id)`,
      )
      .run(service.parent)
  })
  await publishEvent('settings', { section: 'accounts' })
}
/** Removes the account with everything Postroom stored for its services; the servers keep their data. */
export async function removeConnectedAccount(id: number) {
  await getConnectedAccount(id)
  const children = await db()
    .prepare(
      `SELECT 'mail' AS kind,id FROM mail_accounts WHERE connected_account_id=?
      UNION ALL SELECT 'groupware',id FROM groupware_accounts WHERE connected_account_id=?`,
    )
    .all<{ kind: 'mail' | 'groupware'; id: number }>(id, id)
  // Through each service's own removal, so live mail watchers stop and caches clear.
  for (const child of children) {
    if (child.kind === 'mail') await removeMailAccount(child.id)
    else await removeGroupwareAccount(child.id)
  }
  await db().prepare('DELETE FROM connected_accounts WHERE id=?').run(id)
  await publishEvent('settings', { section: 'accounts' })
}

export const presetAccountSchema = z.object({
  provider: z.enum(['icloud', 'fastmail', 'gmail', 'yahoo']),
  label: z.string().trim().max(100).default(''),
  email: z.string().trim().min(3).max(320),
  password: z.string().min(1).max(1024),
  services: z.array(z.enum(['mail', 'calendars', 'contacts'])).min(1),
})
/**
 * Adds a well-known provider in one step: its mail, calendars and contacts under one account, with
 * the servers filled in. Each login is checked; if any service fails, nothing is kept.
 */
export async function addPresetAccount(input: z.infer<typeof presetAccountSchema>) {
  const preset = connectedProviders[input.provider]
  const mail =
    input.services.includes('mail') && preset.imap
      ? await prepareMailAccount({
          provider: input.provider,
          label: input.label || preset.label,
          email: input.email,
          server: preset.imap.host,
          port: preset.imap.port,
          security: preset.imap.security,
          user: input.email,
          password: input.password,
          smtp: preset.smtp && { ...preset.smtp, useMailCredentials: true, user: '' },
        })
      : undefined
  const groupware: Parameters<typeof createGroupwareAccount>[0][] = []
  for (const [service, kind, url] of [
    ['calendars', 'caldav', preset.caldav],
    ['contacts', 'carddav', preset.carddav],
  ] as const) {
    if (!input.services.includes(service) || !url) continue
    const fields = {
      provider: input.provider === 'icloud' || input.provider === 'fastmail' ? input.provider : undefined,
      kind,
      label: `${input.label || preset.label} ${service}`,
      url,
      user: input.email,
      password: input.password,
      syncMinutes: null,
    } as const
    const { dav } = await testGroupwareAccount(fields)
    groupware.push({ ...fields, ...dav })
  }
  const parent = await transaction(async () => {
    const id = await createConnectedAccount(input.provider, input.label || preset.label)
    if (mail) await createMailAccount({ ...mail, connectedAccountId: id })
    for (const service of groupware) await createGroupwareAccount({ ...service, connectedAccountId: id })
    return id
  })
  if (mail) await startSavedMailAccount()
  if (groupware.length) {
    clearDavCache()
    await publishEvent('settings', { section: 'groupware' })
  }
  await publishEvent('settings', { section: 'accounts' })
  return { id: parent }
}
