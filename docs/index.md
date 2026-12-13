# Postroom documentation

This page describes what Postroom does and what it does not do yet, and links to each guide. Postroom is a self-hosted workspace for mail, calendars and contacts. One server holds your accounts and serves the web app, the desktop apps and the Android app.

![The Inbox with a message open](images/inbox-dark.webp)

## Guides

| Guide | Use it to |
| --- | --- |
| [Run a Postroom server](installation.md) | Start the server in a container and connect your accounts. |
| [Install and set up the apps](apps.md) | Install an app, sign in and turn on notifications. |
| [Export your data](export.md) | Download your mail, calendars and contacts as mbox, iCalendar and vCard files. |
| [Back up and restore a server](backup.md) | Back up the data on a schedule, to a directory or S3, and restore it. |
| [Encrypt the databases](encryption.md) | Encrypt the data at rest, and keep the key apart. |
| [Upgrade a server](upgrade.md) | Move to a new release. |
| [Server configuration](configuration.md) | Look up a setting, the data directory or a process. |
| [Publish a release](releases.md) | Tag a version and publish the image, the apps and the update feed. |
| [Development](development.md) | Run, change and check the server and the apps. |
| [Documentation style](STYLE.md) | Write documentation for this project. |

## Contract

### Mail

Postroom connects to mail servers over IMAP and SMTP. It keeps a copy of each account's mail in its own database, so lists and search do not wait for the mail server. New mail arrives through IMAP IDLE, within seconds. IDLE watches each account's Inbox and Junk, and the folder open in the app. Postroom checks the other folders every 15 minutes, and reads each folder in full once a day.

- One **Inbox** shows the Inbox of every account. Each account also shows its own folders.
- The Inbox groups a day's mail into bundles, such as **Orders** or **Studio**, by their tags.
- Highlight cards pull out what a message is about, such as a parcel's delivery state and its tracking number.
- The reader shows a conversation's messages together, with their attachments.
- Remote images and other external content stay blocked until you allow them for a message or a sender.
- **Files** lists every attachment in your mail.
- The composer saves drafts as you type. Sent mail waits in the **Outbox** for the undo send window, which you set in Settings → Mail.
- A right-click on a message opens its actions. A selection of messages acts as one.
- OpenPGP public keys check the signed parts of received mail.

![Right-click actions on a message](images/context-menu.webp)

![A new message](images/compose.webp)

### Search

Search looks through mail, contacts and calendars from one box, at the top of the window or with ⌘K. **Keyword** search matches words. **Semantic** search matches meaning, and needs an AI provider for its embeddings. **Hybrid**, the default, combines both.

![Search results for "workshop"](images/search.webp)

### Calendar

Postroom syncs calendars over CalDAV, such as Nextcloud's. It shows a day, a week or a month, with an agenda of the coming events beside it.

- An event shows its place on a map, with links to OpenStreetMap, Google Maps and Apple Maps.
- An event can have any number of alerts, at a time before or after it starts or ends.
- New events start with the default alerts from Settings → Calendar & contacts.

![The month view in light mode](images/calendar.webp)

![An event with its place on a map](images/event.webp)

### Contacts

Postroom syncs address books over CardDAV. A contact card shows the contact's addresses, dates, online accounts and work details. It counts down to birthdays and anniversaries. **Find mail** lists your mail with the contact.

![A contact card](images/contacts.webp)

### AI and assistants

AI is off until you choose a provider in Settings → AI. Postroom works with Requesty, OpenRouter, OpenAI and a local Ollama.

- AI tagging suggests tags for new mail, with its confidence. You accept or reject each suggestion.
- Semantic search uses embeddings of your mail.
- Inbox highlights read new mail for highlight cards.
- Settings → AI shows what each kind of request costs.

The Model Context Protocol (MCP) endpoint lets assistants, such as Claude, read and act on your mail, calendars and contacts. You turn it on in Settings → MCP access. A local client uses a personal token. An assistant on the web signs in with OAuth and shows in **Connected apps**.

### Notifications

The desktop apps, browsers and the Android app show notifications for new Inbox mail and for calendar alerts. Pressing one opens the message or the event.

- A browser shows them with Web Push, also with no Postroom tab open.
- The Android app gets them through ntfy, a UnifiedPush app, also with Postroom closed. The server encrypts each one, so ntfy cannot read it.
- The desktop apps' tray shows the unread count, and the apps can open at login.

[Install and set up the apps](apps.md)

### Appearance

Postroom has 12 color schemes, such as Catppuccin, Nord and Solarized, each with dark and light variants where the scheme has them. The mode follows the system, or stays light or dark. An accent color, the typeface and the reading font are your choice.

![The Catppuccin scheme with the folder bar collapsed](images/theme.webp)

![The Inbox in light mode](images/inbox-light.webp)

![Settings → Appearance](images/appearance.webp)

### Accounts and security

- The first user is the administrator. Other users need an invite, or open sign-up.
- Sign-in takes a password, with optional two-step sign-in by an authenticator app.
- Passkeys sign you in without a password.
- A new password needs at least 15 characters, or 8 with a passkey or two-step sign-in. Postroom refuses common passwords.
- A session ends after 30 days without use, and 180 days after its sign-in. The apps then ask you to sign in again.
- Changes to passkeys, two-step sign-in, MCP access and other users' access ask you to confirm it's you, unless you signed in or confirmed in the last 10 minutes.
- Settings → Security lists the signed-in browsers, and signs them out.
- Settings → Profile exports your mail, calendars and contacts as one archive of mbox, iCalendar and vCard files. The server keeps it encrypted for 7 days.
- The administrator manages users and invites, reads the audit log, and watches the server in Settings → System.
- **Activity**, in the account menu, lists the server's syncs and other jobs.
- Stored passwords and keys are encrypted with the server's master key. The databases can be encrypted whole with SQLCipher, and backups leave the master key out.
- The server backs itself up on a schedule, to a directory or to S3-compatible storage. age can encrypt the archives.

[Sessions](configuration.md#sessions) · [Server data directory](configuration.md#data-directory) · [Back up and restore a server](backup.md) · [Encrypt the databases](encryption.md) · [Export your data](export.md)

![The account menu](images/account-menu.webp)

### Apps

| App | Notes |
| --- | --- |
| Web | Served by the server at its address. Notifications through Web Push. It updates with the server. |
| macOS | Apple silicon. Notifications, tray and automatic updates. |
| Windows | Installer and archive. Notifications, tray and automatic updates. |
| Linux | `.deb`, `.rpm`, AppImage, Flatpak and archive. Notifications, tray and automatic updates. |
| Android | APK. Notifications through ntfy. It tells you about a new release. |

On a phone, the app shows one pane at a time. A side menu holds the folders and the pages.

<p>
  <img src="images/phone-inbox.webp" alt="The Inbox at phone width" width="300">
  <img src="images/phone-reader.webp" alt="A message at phone width" width="300">
</p>

## Defaults

| Area | Default |
| --- | --- |
| External content in mail | Blocked, until you allow it for a message or a sender. |
| AI | Off, until you choose a provider. |
| MCP access | Off, until you turn it on. |
| Notifications | Off on each device, until you turn them on there. |
| Color mode | Follows the system. |

## Limits

Postroom does not do these yet:

- Android notifications through Firebase Cloud Messaging (FCM). The server can send them, but the app uses ntfy only.
- Sign-in to Gmail or Outlook with OAuth. Use the provider's IMAP access with an app password instead.
- Microsoft Exchange and JMAP accounts.
- Answering or sending calendar invitations. A highlight card shows an invitation's event, and opens the invitation.
- S/MIME, and OpenPGP encryption and signing of the mail you send.
- Server-side mail filters (Sieve), vacation replies and snoozing.
- An iOS app, and a macOS app for Intel Macs. The web app runs on them in a browser.
- Signed macOS and Windows apps. The first start needs an extra step. [Install and set up the apps](apps.md)

## Source

- What changed in each release: [changelog](../CHANGELOG.md)
- Server: [backend](../backend/)
- Apps: [frontend](../frontend/)
