import { z } from 'zod'
import { createError } from 'h3'
import { db } from './db'
import { publishEvent } from './events'
import { readSetting, writeSetting } from './settings'
import { currentMailAccount, mailboxScope, updateMailAccount } from './mail-accounts'
import { defaultMailPreferences, type MailPreferences } from '../../shared/mail'
export const mailPreferencesSchema = z
  .object({
    markReadDelay: z.number().int().min(0).max(300).nullable().default(3),
    mirrorLabels: z.boolean().default(true),
    folders: z
      .object({
        archive: z.string().max(512),
        trash: z.string().max(512),
        junk: z.string().max(512),
        sent: z.string().max(512),
        drafts: z.string().max(512),
      })
      .default(defaultMailPreferences.folders),
    smtpPort: z.union([z.literal(465), z.literal(587)]).default(465),
    signature: z.string().max(10000).default(''),
    sendDelay: z.number().int().min(0).max(30).default(5),
  })
  .strict()
export async function mailPreferences(): Promise<MailPreferences> {
  const raw = await readSetting('mail.preferences')
  let value: MailPreferences
  try {
    value =
      raw === null ? structuredClone(defaultMailPreferences) : mailPreferencesSchema.parse(JSON.parse(raw))
  } catch {
    value = structuredClone(defaultMailPreferences)
  }
  // Special folders are per mail account: show the current one's.
  const account = await currentMailAccount()
  if (account) value.folders = { ...defaultMailPreferences.folders, ...account.folders }
  return value
}
export async function saveMailPreferences(input: unknown) {
  const value = mailPreferencesSchema.parse(input)
  // Settings edits each mailbox's folders with the mailbox; only callers that pass folders change them here.
  const withFolders = !!input && typeof input === 'object' && 'folders' in input
  const scope = await mailboxScope()
  for (const path of withFolders ? Object.values(value.folders) : []) {
    if (
      path &&
      !(await db()
        .prepare(`SELECT 1 FROM mailboxes WHERE path=? AND selectable=1 AND ${scope.sql}`)
        .get(path, ...scope.params))
    ) {
      throw createError({ statusCode: 400, message: 'Choose an existing selectable mail folder.' })
    }
  }
  await writeSetting('mail.preferences', value)
  // Special folders belong to a mail account; these settings edit the current (default) one.
  const account = await currentMailAccount()
  if (account && withFolders) await updateMailAccount(account, { folders: value.folders })
  if (value.mirrorLabels) {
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
  return value
}
/** The current mail account's folder for a role: its saved choice, else the server's special-use folder. */
export async function mailFolder(role: keyof MailPreferences['folders']) {
  const account = await currentMailAccount()
  const configured = account?.folders[role]
  const scope = await mailboxScope()
  const row = (
    configured
      ? await db()
          .prepare(`SELECT path FROM mailboxes WHERE path=? AND selectable=1 AND ${scope.sql}`)
          .get(configured, ...scope.params)
      : await db()
          .prepare(
            `SELECT path FROM mailboxes WHERE special_use=? AND selectable=1 AND ${scope.sql} ORDER BY id LIMIT 1`,
          )
          .get('\\' + role[0]!.toUpperCase() + role.slice(1), ...scope.params)
  ) as {
    path: string
  } | null
  if (!row) {
    throw createError({
      statusCode: 409,
      message: `Choose the ${role} folder of this mail service in Settings → Accounts.`,
    })
  }
  return row.path
}
