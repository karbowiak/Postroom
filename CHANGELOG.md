# Changelog

This file records the notable changes of each Postroom release. A release's section is its GitHub release notes. Add changes under **Unreleased** as they land, and give them the version when you release. [Publish a release](docs/releases.md)

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.4] - 2026-12-13

Wide HTML mail fits a phone's screen and uses its whole width, and a selection offers Mark as unread. Update the server too: it scales the mail.

### Changed

- Mark as unread shows a closed envelope, as mail apps draw it. Before, it was an envelope with a plus, which read as new mail.

### Fixed

- An HTML message wider than the reader is scaled down to fit it, as mail apps show it. Before, a newsletter laid out 600 pixels wide ran off the right side of a phone. The sanitizer removes a message's own styles for small screens, so its fixed layout stayed.
- On a phone, an HTML message uses the screen's whole width, with a narrow margin of its own. Before, it lost 36 points on each side.
- On a phone, the selection bar offers Mark as unread when every selected message is read, and its More menu offers only the read and flag actions that change something.
- With several messages selected, a message's menu offers Mark read and Mark unread, and Flag and Remove flag, as the selection's messages need. Before, it went by the one message pressed.

## [0.4.3] - 2026-12-13

On a phone, an HTML message scrolls as one page with its header, and a mail list refreshes when you pull it down.

### Added

- On a phone, pull a mail list down from its top to refresh it.

### Fixed

- On Android and iOS, a drag on an HTML message scrolls the whole message, its header with it. Before, the message's web view kept the drag, so only a drag on the header scrolled. A tap on a link still opens it. Text in an HTML message can no longer be selected there; its Text version can be.
- On a phone, search's quick actions show their whole names, on two lines where needed. Before, "Needs review", "Appearance" and "Connect MCP" were cut off.
- On a phone, a contact's job title is centered without its icon. Before, the icon sat apart from a title that wrapped.

## [0.4.2] - 2026-12-13

The phone app scrolls smoothly, swipes without selecting, and Android's back gesture steps back through the app instead of leaving it.

### Changed

- On a phone, the top bar and the list's tool row stay in place while the list scrolls. Before, they slid away on the way down, which made the scroll judder and cut a fling short.
- While messages are selected, a click on another message selects it instead of opening it, on every platform. Before, only phones did this.
- On a phone, the selection bar fits the screen. It shows Clear selection, the count, Archive, Delete, Move and Mark as read or unread. Junk, flags, tags, AI tag suggestions and Read message are under More.

### Fixed

- Android's back button and back gesture step out of what is open: the drawer, a selection, the open message, a contact, a settings section or an event. Then they go back to the Inbox. At the Inbox, back leaves the app. Before, back always left the app.
- On a phone, a swipe on a message no longer selects it or opens it. The phone took a slow swipe for a long press, or the release for a tap.
- On a phone, the last message scrolls up clear of the compose button.
- On a phone, the calendar no longer runs past the screen's edges.
- On a narrow screen, the Activity page's tiles wrap their text instead of cutting it off.

## [0.4.1] - 2026-12-13

The apps keep you signed in when you quit and open them again. Install this release over the earlier one; from here on, a restart keeps you signed in. On macOS, an update still asks you to sign in once.

### Changed

- The macOS app is signed with Postroom's own certificate, with Hardened Runtime, not ad hoc. Opening it the first time still needs the `xattr` step, until an Apple Developer ID signs it.

### Fixed

- The desktop and Android apps keep you signed in when you quit and open them again. They keep the session in the system's secure store: the Keychain, the Credential Manager, the Secret Service or the Android Keystore. Signing out, or a session that ends on the server, removes it. Before, they forgot it at every start.
  - On macOS, you sign in once more after each update, until an Apple Developer ID signs the app: the Keychain ties a saved sign-in to the exact build.
  - On Linux without a Secret Service, and in the Flatpak, the app still asks you to sign in at each start.
  - Development builds no longer keep the session in a plain-text file, and a start removes the copy earlier builds left.

## [0.4.0] - 2026-12-13

Scheduled backups of a running server, to a directory or S3, encrypted with age when you give a recipient. And an export of your own mail, calendars and contacts in standard formats. Backups stay off until `POSTROOM_BACKUP_DIR` or `POSTROOM_BACKUP_S3_URL` is set.

### Added

- A running server backs itself up on a schedule: to a directory (`POSTROOM_BACKUP_DIR`), to S3-compatible storage (`POSTROOM_BACKUP_S3_URL`), or to both.
  - Each backup is one `postroom-<time>.tar` archive.
  - Every 24 hours by default; each destination keeps the newest 7, and prunes only after a new archive arrives.
  - The server keeps serving while it backs up, and encrypted databases stay encrypted in the archive. [Back up and restore a server](docs/backup.md)
- `POSTROOM_BACKUP_AGE_RECIPIENT` encrypts backup archives with age, to a key pair you keep off the server. Without it, the server warns at start that whoever gets an archive can read it.
- Settings → System shows the backups: destinations, encryption, the last success and failure, and the next run. **Back up now** runs one, after a confirmation.
- `database:backup --to-configured` backs up a running server at once. `database:restore` restores `.tar` and `.tar.age` archives, with `--identity` for an encrypted one.
- Export your data. Settings → Profile builds one ZIP archive of your mail, calendars and contacts.
  - Mail is one mbox file per folder, with the original messages and their attachments. Calendars are iCalendar, contacts are vCard.
  - Its README lists messages whose body Postroom has not downloaded.
  - Starting an export asks you to confirm it's you.
  - The server keeps the archive encrypted, with a key of its own, for 7 days.
  - The desktop and Android apps save an export of up to 8 MB; download a larger one in a browser. [Export your data](docs/export.md)

## [0.3.1] - 2026-12-13

The rest of the security review: sessions that end, a confirmation before changes that grant access, a stronger password rule, logs without provider text, and a release pipeline that installs only pinned tools. A session from before the upgrade ends if it was last used more than 30 days ago, or signed in more than 180 days ago.

### Added

- "Confirm it's you". Some changes need a sign-in or a confirmation from the last 10 minutes:
  - changes to passkeys and to two-step sign-in
  - turning on MCP access, and new MCP tokens
  - approving an OAuth app
  - an administrator's invitations, reset links, role changes, disabling and deleting

  The apps ask for the password (and a code), or a passkey, then finish the change. New endpoints: `POST /api/account/verify`, `POST /api/account/verify/passkey/options` and `POST /api/account/verify/passkey`.
- Each HTTP response has an `X-Request-Id` header, and that request's log lines carry the same ID. A failed request logs one `Request failed` line with its status and failure category. Jobs log their ID, kind and attempt, and a failed job logs `Job failed`.

### Changed

- A session ends after 30 days without use, and 180 days after its sign-in, instead of lasting a year. Renewal no longer extends it. `POSTROOM_SESSION_IDLE_DAYS` and `POSTROOM_SESSION_MAX_DAYS` set the limits.
- New passwords need 15 characters, or 8 for an account with a passkey or two-step sign-in (before: 10). Existing passwords keep working.
- Turning off two-step sign-in and replacing recovery codes ask through the confirmation dialog, not a password field in the page.

### Security

- Postroom refuses common passwords, from the NCSC list in SecLists. Without a recent confirmation, a stolen session cookie can no longer:
  - add a passkey
  - turn on MCP or create a token
  - approve an OAuth app
  - change two-step sign-in, or other users' access
  - create an invitation
- Logs name a failure by its category, such as `connection refused` or `AI provider returned HTTP 503`, never by its text. Before, `RUST_LOG=debug` could log what an IMAP, SMTP, DAV or AI provider answered, and the scheduler logged whole error chains.

- CI, the release and the container image install NSH only after its archive matches a SHA-256 pinned in the repository. Before, they ran nsh.dev's installer as it was at the time, which checked the archive only against a checksum from the same release.
- CI checks the server's dependencies against the RustSec advisories with `cargo audit`.

## [0.3.0] - 2026-12-13

Encryption at rest, backups without the master key, and an application menu in the desktop apps. Restoring a backup made with this release needs the master key: keep a copy of `master.key` apart from the backups, such as in a password manager. Encryption is off until `POSTROOM_ENCRYPT_DATABASES=true` turns it on.

### Added

- Encryption at rest. `POSTROOM_ENCRYPT_DATABASES=true` encrypts every database with SQLCipher before the server starts, and the log shows its progress and the time left. `false` decrypts them again; without the setting, each database stays as it is. Each database has a key of its own, derived from the master key. [Encrypt the databases](docs/encryption.md)
- `POSTROOM_MASTER_KEY_FILE` keeps the master key outside the data directory, such as in a mounted secret.
- The desktop apps have an application menu. On macOS: the Postroom menu (About, Check for Updates…, Settings…), File, Edit, View, Message, Window and Help. On Windows and Linux the same menus start the top bar. The Message commands work only while a message is open or selected.
- Command shortcuts in the desktop and mobile apps, which the menu shows: New Message ⌘N, Reply ⌘R, Reply All ⇧⌘R, Forward ⇧⌘F, Archive ⌃⌘A, Move to Junk ⇧⌘J, Mark as Read or Unread ⇧⌘U, Flag ⇧⌘L, Mail, Calendar and Contacts ⌘1 to ⌘3, Settings ⌘,, Show or Hide Sidebar ⌃⌘S and Keyboard Shortcuts ⌘/. On Windows and Linux they use Ctrl, with Archive on Ctrl+Shift+A and the sidebar on F9.

### Changed

- Shortcuts show as each platform writes them: ⌥←, ⇧⌘J and ⌫ on a Mac, Alt+←, Ctrl+Shift+J and Backspace on Windows and Linux. The tooltips of the message toolbar, the calendar arrows and the top bar show their shortcut.
- `!` and Move to Junk mark a message in a Junk folder as not junk.

### Security

- Backups leave the master key out. Before, whoever had a backup had the key to its stored credentials as well. A backup's `manifest.json` names the key it needs, and `database:restore` takes it with `--master-key`. Backups from 0.2.2 and earlier still restore without it.

### Fixed

- On macOS, typing `?` or `/` on a keyboard layout that types them with Shift, such as Danish, no longer plays the system alert sound.
- Shift with the arrow keys on a pane divider no longer plays the system alert sound on macOS.

## [0.2.2] - 2026-12-13

Security fixes from a review of the server, semantic search through a vector index, and mail sync that reads only what changed. The first start builds the search index before the server answers, which takes seconds to a few minutes on a large mailbox. A new server asks for its setup code, printed in the log, at the first registration.

### Changed

- Dialogs, search, the phone's action sheets and the side menu blur the page behind them as well as darkening it. On Linux, and on Android before 12, the page is only darkened.
- Mail syncs much less. An IDLE notification syncs only the folder it names, where before it synced every folder of the account. IDLE watches the Inbox, Junk and the folder open in the app. The other folders are checked every 15 minutes, with one STATUS command each (every 5 minutes while IDLE is unavailable), and each folder is read in full once a day instead of every 6 hours. Each mail account keeps a second IMAP connection open, for Junk.
- Searching mail by meaning reads a vector index instead of every stored vector. On a mailbox of 57,000 passages a search takes about 0.2 seconds instead of over a second, and finds the same top 200 messages. The first start after the upgrade builds the index before the server answers, and the log shows how far it is and about how long is left: about 6 seconds for that mailbox.
- The server's SQLite is SQLCipher's build, with OpenSSL and the sqlite-vec extension compiled in. Databases stay ordinary SQLite files; encrypting them comes in a later release. Building the server needs Perl and Make as well as a C compiler.

### Security

- `POSTROOM_TRUSTED_PROXIES` lists proxies on other hosts, such as a cluster's ingress, whose forwarded client address counts. Before, only a proxy on loopback was trusted, so behind any other proxy every client shared the proxy's address and its sign-in rate limit: someone guessing passwords could lock everyone out.
- The first registration needs the server's setup code, which the server prints in its log when it starts without users (or takes from `POSTROOM_SETUP_CODE`). Before, whoever reached a new server first became its administrator.
- A reset link also disconnects the user's apps: the personal MCP token, connected apps and their pending authorizations. It is on by default, and the administrator can turn it off. Before, a reset ended only browser sessions. Disabling an account now disconnects the apps for good, so enabling it again brings none back.
- A connected app's refresh token that is used again after it was replaced disconnects that app, and the audit log records it. Someone else has a copy of the token at that point (RFC 9700). A reuse within 30 seconds, as from an app's own parallel refreshes, is only refused.
- The audit log records password changes, two-step sign-in turned on or off, replaced recovery codes, MCP access turned on or off, personal MCP tokens created and revoked, and apps connected to MCP. Each one is written in the transaction that makes the change. The audit screen names each of these, and passkey changes too.

### Fixed

- Search waits for a pause in typing before it searches mail by meaning. Before, every letter typed started a semantic search, each embedding the query and reading every stored vector, so they queued up behind each other.
- `?` opens the keyboard shortcuts on keyboard layouts that type it with another key than the US layout, such as Danish, Norwegian, Swedish and German (Shift and the key right of 0). `/` (search) and `!` (Move to Junk) also work by the character typed, so a Danish `/` (Shift+7) opens search.
- The container image starts. The 0.2.0 and 0.2.1 images stop with "has no index.html": `nsh package` writes the web app into a folder named after the app, and the server looked one folder up. The server now finds the app in that folder. With those images, set `POSTROOM_WEB_DIR=/usr/share/postroom/web/Postroom`.
- Writes no longer wait up to a second behind background work, which logged them as slow statements. Each claim of AI work read every queued item while it held the mailbox's write lock. Embedding, tagging, highlights, notifications, keyword mirroring and large folder changes also read or deleted in bulk while they held it. Now they read first, then write in short transactions.
- Syncing a large folder holds up other writes for much less time. A folder of 74,000 messages held the mailbox's write lock for about a second while it read its cached messages, so other writes waited. It now reads them first.
- Settings → System opens at once on a large mailbox. The storage breakdown reads the whole database, which took 20 seconds on a server's disk, so the server now measures it in the background and the panel shows it when it is ready.

### Documentation

- How to open the macOS app, which is not signed with an Apple Developer ID yet: remove the quarantine flag with `xattr`.
- Kubernetes: turn off service links, whose `POSTROOM_PORT` stops the server.

## [0.2.1] - 2026-12-13

Notifications on the desktop, in browsers and on Android, calendar alerts, and apps that update themselves. The 0.2.0 apps cannot update themselves: install 0.2.1 over them once, and the apps offer each later release.

### Added

- Desktop notifications for new Inbox mail, with the sender and subject. Pressing one opens the message. Settings → Notifications turns them on and sends a test.
- A tray icon with the unread count. Closing the window keeps Postroom running in the tray, so notifications keep coming. The Dock or taskbar badge counts unread mail.
- Open Postroom at login, in Settings → Notifications.
- Browser notifications. Postroom in a browser turns on Web Push in Settings → Notifications, and shows new Inbox mail and calendar alerts also with no Postroom tab open. Pressing one opens the message or the event. The server serves the service worker at `/push-worker.js`.
- Android notifications through ntfy (UnifiedPush). The Android app registers with ntfy in Settings → Notifications, and shows new Inbox mail and calendar alerts also with Postroom closed. The server encrypts each notification, so ntfy cannot read it. Pressing one opens the message or the event.
- Calendar alerts. An event has any number of alerts: Apple Calendar's choices (at the time of the event, 5 minutes to 2 days before, or at 09:00 for all-day events) or a custom time. Alerts set in other calendar apps count too. Each alert reaches your devices as a notification that opens the event.
- Default alerts for new events and new all-day events, in Settings → Calendar.
- Automatic updates. The desktop and Android apps look for a new release and ask before they update, with its notes. The desktop apps install it themselves; Android opens the new APK. **Check for updates…** is in the account menu.
- App icons drawn for each platform: inset with a shadow on macOS, and an adaptive icon with a themed layer on Android.

### Changed

- The macOS app is for Apple silicon only, which halves its build time. On an Intel Mac, keep the 0.2.0 app or use Postroom in a browser.
- Sign-in checks that a Postroom server answers at the address before it keeps it, and says when the address is a mail server instead. A local address such as `127.0.0.1:3210` uses plain HTTP.
- The server tells a desktop app about new notices while its window is visible behind other windows, not only while it is hidden.

### Fixed

- A sign-in at another name of the server than its `POSTROOM_PUBLIC_URL` says how to fix it, instead of "Request origin is not allowed".
- On a phone, the reader's remote content controls, such as **Block sender**, wrap onto a new line instead of running off the screen.

### Documentation

- A feature overview with screenshots, and separate guides for running, backing up and upgrading a server, setting up the apps and publishing a release.

## [0.2.0] - 2026-12-13

The first release of the Rust server and the Native Shell apps. It replaces the Nuxt, Bun and PostgreSQL version (0.1.x), which stays on the `old_version` branch. This version does not read the 0.1.x PostgreSQL database: back up its data before you move.

### Added

- The Rust server: mail over IMAP with IDLE, calendars and contacts over CalDAV and CardDAV, the Model Context Protocol (MCP) with OAuth, passwords, TOTP and passkeys. One container image serves the API, MCP and the web app.
- Mail: an Inbox of highlights and conversations, AI tags and highlights for Inbox mail, search by words and by meaning, and a conversation view with a map of the reader.
- Apps for the web, macOS, Windows, Linux (`.deb`, `.rpm`, AppImage, Flatpak) and Android. The Android app installs as an update over the 0.1.x app.

[Unreleased]: https://github.com/karbowiak/Postroom/compare/v0.4.4...HEAD
[0.4.4]: https://github.com/karbowiak/Postroom/releases/tag/v0.4.4
[0.4.3]: https://github.com/karbowiak/Postroom/releases/tag/v0.4.3
[0.4.2]: https://github.com/karbowiak/Postroom/releases/tag/v0.4.2
[0.4.1]: https://github.com/karbowiak/Postroom/releases/tag/v0.4.1
[0.4.0]: https://github.com/karbowiak/Postroom/releases/tag/v0.4.0
[0.3.1]: https://github.com/karbowiak/Postroom/releases/tag/v0.3.1
[0.3.0]: https://github.com/karbowiak/Postroom/releases/tag/v0.3.0
[0.2.2]: https://github.com/karbowiak/Postroom/releases/tag/v0.2.2
[0.2.1]: https://github.com/karbowiak/Postroom/releases/tag/v0.2.1
[0.2.0]: https://github.com/karbowiak/Postroom/releases/tag/v0.2.0
