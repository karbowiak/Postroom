import { createError } from 'h3'
import { withAccount } from './account-context'
import { authDb } from './accounts'
import { db, safeError, transaction } from './db'
import { z } from 'zod'
import { groupwareAccountSummaries, removeGroupwareAccount, saveGroupwareAccount } from './connections'
import { addMailAccount, mailAccountSummaries, removeMailAccount } from './mail-account-settings'
import { publishEvent } from './events'
import { createConnectedAccount, getConnectedAccount, type ConnectedRow } from './connected-account-store'
import {
  connectedProviders,
  type ConnectedAccountView,
  type ConnectedProvider,
} from '../../shared/connected-accounts'

/**
 * A provider login a user added, with the services it provides underneath: mail accounts and
 * groupware accounts point at it. Settings → Accounts shows one card per connected account.
 */

/** Every connected account with its mail and its calendars and contacts, for Settings → Accounts. */
export async function connectedAccountViews(): Promise<ConnectedAccountView[]> {
  await attachOrphans()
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
      .all<{ kind: 'mail' | 'groupware'; id: number; parent: number | null }>(),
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
      .get<{ parent: number | null }>(serviceId)
    if (!service) throw createError({ statusCode: 404, message: 'That service no longer exists.' })
    if (service.parent === connectedAccountId) return
    await db()
      .prepare(`UPDATE ${table} SET connected_account_id=? WHERE id=?`)
      .run(connectedAccountId, serviceId)
    if (service.parent) {
      await db()
        .prepare(
          `DELETE FROM connected_accounts c WHERE id=? AND NOT EXISTS(SELECT 1 FROM mail_accounts WHERE connected_account_id=c.id)
          AND NOT EXISTS(SELECT 1 FROM groupware_accounts WHERE connected_account_id=c.id)`,
        )
        .run(service.parent)
    }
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

/**
 * Gives every mail and groupware account without one a parent of its own, named after it. Runs at
 * startup (accounts from before connected accounts) and after creating services outside Settings.
 */
export async function attachConnectedAccountsFor(accountId: string) {
  await withAccount(accountId, attachOrphans)
}
async function attachOrphans() {
  const orphans = await db()
    .prepare(
      `SELECT 'mail' AS kind,id,'imap' AS provider,label FROM mail_accounts WHERE connected_account_id IS NULL
        UNION ALL SELECT 'groupware',id,kind,label FROM groupware_accounts WHERE connected_account_id IS NULL
        ORDER BY 1 DESC,2`,
    )
    .all<{ kind: 'mail' | 'groupware'; id: number; provider: ConnectedProvider; label: string }>()
  for (const orphan of orphans) {
    await transaction(async () => {
      const parent = await createConnectedAccount(orphan.provider, orphan.label)
      await db()
        .prepare(
          `UPDATE ${orphan.kind === 'mail' ? 'mail_accounts' : 'groupware_accounts'} SET connected_account_id=? WHERE id=?`,
        )
        .run(parent, orphan.id)
    })
  }
}
export async function attachConnectedAccounts() {
  for (const { id } of await authDb().prepare('SELECT id FROM accounts').all<{ id: string }>()) {
    try {
      await attachConnectedAccountsFor(id)
    } catch (error) {
      console.error(`[accounts] could not group the accounts of ${id}: ${safeError(error)}`)
    }
  }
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
  const parent = await createConnectedAccount(input.provider, input.label || preset.label)
  try {
    if (input.services.includes('mail') && preset.imap) {
      await addMailAccount({
        provider: input.provider,
        connectedAccountId: parent,
        label: input.label || preset.label,
        email: input.email,
        server: preset.imap.host,
        port: preset.imap.port,
        security: preset.imap.security,
        user: input.email,
        password: input.password,
        smtp: preset.smtp && { ...preset.smtp, useMailCredentials: true, user: '' },
      })
    }
    for (const [service, kind, url] of [
      ['calendars', 'caldav', preset.caldav],
      ['contacts', 'carddav', preset.carddav],
    ] as const) {
      if (!input.services.includes(service) || !url) continue
      await saveGroupwareAccount(
        {
          provider: input.provider === 'icloud' || input.provider === 'fastmail' ? input.provider : undefined,
          connectedAccountId: parent,
          kind,
          label: `${input.label || preset.label} ${service}`,
          url,
          user: input.email,
          password: input.password,
          syncMinutes: null,
        },
        'create',
      )
    }
  } catch (error) {
    await removeConnectedAccount(parent)
    throw error
  }
  await publishEvent('settings', { section: 'accounts' })
  return { id: parent }
}
