import { withAccount } from './account-context'
import { authDb, credentials, saveCredentials } from './accounts'
import { db, safeError } from './db'
import { createMailAccount, listMailAccounts, updateMailAccount } from './mail-accounts'
import { readSetting } from './settings'
import type { MailFolders } from './mail-accounts'

/**
 * Moves one user's mailbox from the encrypted credentials into a mail account: the IMAP login, the
 * outgoing server and the chosen special folders. Existing mailboxes and drafts are attached to it,
 * so nothing re-downloads. The old copy is kept unread, so removing the account later sticks.
 */
export async function migrateLegacyMailFor(id: string) {
  await withAccount(id, async () => {
    const saved = await credentials(id)
    const mail = saved.mail
    if (mail?.host && mail.user && mail.password && !(await listMailAccounts()).length) {
      const stored = await readSetting('mail.preferences')
      const folders = (stored ? JSON.parse(stored).folders : undefined) as MailFolders | undefined
      await createMailAccount({
        label: '',
        email: mail.user.includes('@') ? mail.user : '',
        host: mail.host,
        port: mail.port,
        security: mail.security || 'tls',
        user: mail.user,
        password: mail.password,
        smtp: saved.smtp || null,
        folders: Object.fromEntries(Object.entries(folders || {}).filter(([, path]) => path)),
      })
    }
    // A mailbox login stored again (an older sign-in path) refreshes the matching account's password.
    const match = (await listMailAccounts()).find(
      account => account.host === mail?.host && account.port === mail?.port && account.user === mail?.user,
    )
    if (mail?.password && match && match.password !== mail.password) {
      await updateMailAccount(match, { password: mail.password })
    }
    const [first] = await listMailAccounts()
    if (!first) return
    await db().prepare('UPDATE mailboxes SET mail_account_id=? WHERE mail_account_id IS NULL').run(first.id)
    await db().prepare('UPDATE mail_drafts SET mail_account_id=? WHERE mail_account_id IS NULL').run(first.id)
    if (mail?.host) {
      await saveCredentials(id, {
        ...saved,
        mail: { host: '', port: 993, security: 'tls', user: '', password: '' },
        smtp: null,
        legacyMail: { mail, smtp: saved.smtp || null },
      })
    }
  })
}

export async function migrateLegacyMail() {
  for (const { id } of await authDb().prepare('SELECT id FROM accounts').all<{ id: string }>()) {
    try {
      await migrateLegacyMailFor(id)
    } catch (error) {
      console.error(`[mail] could not move the mailbox for ${id}: ${safeError(error)}`)
    }
  }
}
