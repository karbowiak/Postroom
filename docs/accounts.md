# Connect your accounts

This procedure connects your mail, calendar and contacts providers to Postroom. The result is your mail in the sidebar, and the Calendar and Contacts views when a provider supplies them.

Postroom uses two terms:

- An **account** is one provider login. **Settings → Accounts** shows one card for each account.
- A **service** is one connection in an account: mail, Nextcloud, calendars or contacts.

![Settings, Accounts page with two mail accounts and two groupware accounts](screenshots/accounts-light.png)

## Prerequisites

- A Postroom user. See [Users and sign-in](users.md).
- The server address, username and password for each provider.
- An app password, if the provider uses two-step verification.
- For a private or internal server: an entry in `POSTROOM_PRIVATE_SERVERS`. See [Configuration](configuration.md#outbound-servers).

## Procedure

### Connect iCloud, Fastmail, Gmail or Yahoo

1. Open **Settings → Accounts**.
2. Select **Add an account**.
3. Select the provider.
4. Select **Create an app password**, then create one at the provider.
5. Enter your email address and the app password.
6. Enter a name for the account.
7. For iCloud or Fastmail, select the services to connect.
8. Select the button **Connect** with the provider name.

Postroom tests each service login. If one login fails, Postroom saves nothing.

### Connect other mail

1. Open **Settings → Accounts**.
2. Select **Add an account**, then **Other mail (IMAP)**.
3. Enter a name and your email address.
4. Enter the IMAP server. See [server address formats](#server-address-formats).
5. Enter the username and the password.
6. If the provider has a separate SMTP server, enter the SMTP server, port and security.
7. Select **Connect**.

Postroom tests the IMAP login before it saves. It does not test SMTP at this time.

### Connect Nextcloud, CalDAV or CardDAV

1. Open **Settings → Accounts**.
2. Select **Add an account**.
3. Select **Nextcloud**, **Other calendar (CalDAV)** or **Other contacts (CardDAV)**.
4. Enter a name and the server URL.
5. Enter the username and the password. For Nextcloud, use an app password.
6. Select a sync interval.
7. Select **Test connection**.
8. Select **Connect**.

### Add a service to an existing account

1. Open **Settings → Accounts**.
2. Find the account card.
3. In the row **Add to this account**, select the service type.
4. Complete the form.

## Verification

- The account card shows each service.
- Mail folders appear in the sidebar, and the footer shows the indexed message count.
- **Activity** shows a successful mail run.
- For outgoing mail, select **Edit** on the mail service, then **Test sending**. The result is `Outgoing login and TLS verified. No email was sent.`
- **Calendar** and **Contacts** appear in the navigation when a service supplies them.

## Recovery

| Message                                                                                           | Action                                                             |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `The mail server did not accept this login.`                                                      | Check the username. Use an app password if the provider needs one. |
| `This mailbox is already connected.`                                                              | Edit the existing mail service.                                    |
| `Private network servers must be enabled by the Postroom operator with POSTROOM_PRIVATE_SERVERS.` | Ask the operator to add the hostname to the allowlist.             |
| `This server resolves to a private or reserved network address.`                                  | Ask the operator to add the hostname to the allowlist.             |
| `Public groupware servers require HTTPS.`                                                         | Use an `https://` server URL.                                      |
| `DAV discovery redirected to a different host.`                                                   | Enter the direct DAV URL of the provider.                          |
| `The account type cannot change.`                                                                 | Add a new service of the correct type.                             |

To remove an account, select the trash icon on its card, then **Remove account**. Postroom deletes its local copy only. Nothing on the provider changes, and you can connect the account again.

Removal also deletes queued Outbox mail for that account. Send or cancel queued mail first.

## Provider presets

| Provider | Services                     | IMAP                      | SMTP                             |
| -------- | ---------------------------- | ------------------------- | -------------------------------- |
| iCloud   | Mail, calendars and contacts | `imap.mail.me.com:993`    | `smtp.mail.me.com:587`, STARTTLS |
| Fastmail | Mail, calendars and contacts | `imap.fastmail.com:993`   | `smtp.fastmail.com:465`, TLS     |
| Gmail    | Mail                         | `imap.gmail.com:993`      | `smtp.gmail.com:465`, TLS        |
| Yahoo    | Mail                         | `imap.mail.yahoo.com:993` | `smtp.mail.yahoo.com:465`, TLS   |

- Each preset needs an app password. The form links to the provider page that creates one.
- Gmail and Yahoo supply mail only. Google calendars and contacts need Google sign-in, which Postroom does not support.
- iCloud uses `https://caldav.icloud.com` and `https://contacts.icloud.com`. Fastmail uses `https://caldav.fastmail.com` and `https://carddav.fastmail.com`.
- The preset addresses are not tested against each live provider in CI. If a preset fails, connect the service with the **Other** forms.

The source of the presets is [`shared/connected-accounts.ts`](../shared/connected-accounts.ts).

## Server address formats

| You enter               | Security | Default port |
| ----------------------- | -------- | ------------ |
| `imap.example.com`      | TLS      | 993          |
| `imaps://example.com`   | TLS      | 993          |
| `imap://example.com`    | STARTTLS | 143          |
| `imap.example.com:1993` | TLS      | 1993         |

Postroom has no unencrypted option. Each connection verifies the server certificate.

## Manage accounts

- **Rename an account.** Select the pencil icon on its card.
- **Choose the default mail account.** Select **Make default**. New mail uses the default account.
- **Move a service.** Drag the service row to a different card, or use its move button. Postroom removes a card that has no services left.
- **Change the IMAP host, port or username.** Enter the mailbox password again. Postroom rebuilds the local mail index for that service. Queued messages return to Drafts for review.
- **Set special folders.** Select **Edit** on a mail service, then use **Special folders**.
- **Sync groupware now.** Select the refresh button on the service row.
- **Change the sync interval.** Select **Edit** on a groupware service, then use **Sync**.

For mail behavior, see [Mail](mail.md). For calendars and contacts, see [Calendar and contacts](groupware.md).
