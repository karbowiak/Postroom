import { z } from 'zod'
import { createError } from 'h3'
import { db } from './db'
import { publishEvent } from './events'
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
    signature: z.string().max(10_000).default(''),
    sendDelay: z.number().int().min(0).max(30).default(5),
  })
  .strict()
export function mailPreferences(): MailPreferences {
  const row = db().prepare("SELECT value FROM app_settings WHERE key='mail.preferences'").get() as {
    value: string
  } | null
  try {
    return row ? mailPreferencesSchema.parse(JSON.parse(row.value)) : structuredClone(defaultMailPreferences)
  } catch {
    return structuredClone(defaultMailPreferences)
  }
}
export function saveMailPreferences(input: unknown) {
  const value = mailPreferencesSchema.parse(input)
  for (const path of Object.values(value.folders)) {
    if (path && !db().prepare('SELECT 1 FROM mailboxes WHERE path=? AND selectable=1').get(path)) {
      throw createError({ statusCode: 400, message: 'Choose an existing selectable mail folder.' })
    }
  }
  db()
    .prepare(
      "INSERT INTO app_settings VALUES('mail.preferences',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    )
    .run(JSON.stringify(value), Date.now())
  if (value.mirrorLabels) {
    db()
      .prepare(
        "INSERT INTO mail_keyword_jobs(identity,tag_id,available_at,updated_at) SELECT identity,tag_id,?,? FROM mail_annotations WHERE state='accepted' ON CONFLICT(identity,tag_id) DO UPDATE SET state='queued',attempts=0,available_at=excluded.available_at,error=NULL,updated_at=MAX(mail_keyword_jobs.updated_at+1,excluded.updated_at)",
      )
      .run(Date.now(), Date.now())
  }
  publishEvent('settings', { section: 'mail' })
  return value
}
export function mailFolder(role: keyof MailPreferences['folders']) {
  const configured = mailPreferences().folders[role]
  const row = (
    configured
      ? db().prepare('SELECT path FROM mailboxes WHERE path=? AND selectable=1').get(configured)
      : db()
          .prepare('SELECT path FROM mailboxes WHERE special_use=? AND selectable=1 ORDER BY id LIMIT 1')
          .get('\\' + role[0]!.toUpperCase() + role.slice(1))
  ) as { path: string } | null
  if (!row) throw createError({ statusCode: 409, message: `Choose your ${role} folder in Settings → Mail.` })
  return row.path
}
