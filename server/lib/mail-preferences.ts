import { resolveMailRoles, type RoleMailbox } from '../../shared/mail-folders'
import { z } from 'zod'
import { createError } from 'h3'
import { db, transaction } from './db'
import { publishEvent } from './events'
import { readSetting, writeSetting } from './settings'
import { currentMailAccount, mailboxScope, updateMailAccount } from './mail-accounts'
import { defaultMailPreferences, type MailPreferences } from '../../shared/mail'
export const mailPreferencesSchema = z
  .object({
    markReadDelay: z.number().int().min(0).max(300).nullable(),
    mirrorLabels: z.boolean(),
    folders: z.object({
      archive: z.string().max(512),
      trash: z.string().max(512),
      junk: z.string().max(512),
      sent: z.string().max(512),
      drafts: z.string().max(512),
    }),
    smtpPort: z.union([z.literal(465), z.literal(587)]),
    signature: z.string().max(10000),
    sendDelay: z.number().int().min(0).max(30),
  })
  .partial()
  .strict()
export async function mailPreferences(): Promise<MailPreferences> {
  const raw = await readSetting('mail.preferences')
  let value: MailPreferences
  try {
    value = { ...defaultMailPreferences, ...mailPreferencesSchema.parse(JSON.parse(raw || '{}')) }
  } catch {
    value = structuredClone(defaultMailPreferences)
  }
  // Special folders are per mail account: show the current one's.
  const account = await currentMailAccount()
  if (account) value.folders = { ...defaultMailPreferences.folders, ...account.folders }
  return value
}
export async function validateMailFolders(
  id: number | undefined,
  folders: Partial<MailPreferences['folders']>,
) {
  for (const path of Object.values(folders)) {
    if (
      path &&
      !(await db()
        .prepare('SELECT 1 FROM mailboxes WHERE path=? AND selectable=1 AND mail_account_id=?')
        .get(path, id ?? null))
    ) {
      throw createError({ statusCode: 400, message: 'Choose an existing selectable mail folder.' })
    }
  }
}
export async function saveMailPreferences(input: unknown) {
  const { folders, ...shared } = mailPreferencesSchema.parse(input)
  return await transaction(async () => {
    // Serialize partial saves even when this user still has the default settings and no row.
    await db()
      .prepare(
        "SELECT pg_advisory_xact_lock(hashtextextended('postroom:mail.preferences:' || app.current_account()::text,0))",
      )
      .run()
    const { folders: _folders, ...current } = await mailPreferences()
    const value = { ...current, ...shared }
    if (folders) {
      const account = await currentMailAccount()
      await validateMailFolders(account?.id, folders)
      if (account) await updateMailAccount(account, { folders })
    }
    await writeSetting('mail.preferences', value)
    if (value.mirrorLabels && !current.mirrorLabels) {
      await db()
        .prepare(
          `INSERT INTO work_items(kind,item_key,ref,subject,available_at,created_at,updated_at)
        SELECT 'mirror',tag_id || ':' || identity,tag_id,identity,?,?,? FROM mail_annotations WHERE state='accepted'
        ON CONFLICT(account_id,kind,item_key) DO UPDATE SET state='queued',attempts=0,error=NULL,lease_token=NULL,
        lease_until=NULL,completed_at=NULL,available_at=excluded.available_at,updated_at=excluded.updated_at`,
        )
        .run(Date.now(), Date.now(), Date.now())
    }
    await publishEvent('settings', { section: 'mail' })
    return await mailPreferences()
  })
}
/** The current mail account's folder for a role: its saved choice, then SPECIAL-USE, then a root alias. */
export async function mailFolder(role: keyof MailPreferences['folders']) {
  const account = await currentMailAccount()
  const configured = account?.folders[role]
  const scope = await mailboxScope()
  const boxes = await db()
    .prepare(
      `SELECT path,name,special_use,delimiter FROM mailboxes WHERE selectable=1 AND ${scope.sql} ORDER BY path`,
    )
    .all<RoleMailbox>(...scope.params)
  const primary = resolveMailRoles(boxes, account?.folders).find(group => group.role === role)?.path
  if (!primary || (configured && primary !== configured)) {
    throw createError({
      statusCode: 409,
      message: `Choose the ${role} folder of this mail service in Settings → Accounts.`,
    })
  }
  return primary
}
