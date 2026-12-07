# Changelog

This changelog records user-visible changes to the Postroom server and web workspace. See the [app changelog](CHANGELOG-apps.md) for native changes after 0.1.4.

Both changelogs follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/). Entries through 0.1.4 cover the combined releases.

## [Unreleased]

## [0.1.12] - 2026-12-07

### Added

- Inbox cards can use a separate Chat model for highlights, so mail tagged by a Decision model also gets AI-filled cards. Turn it on in **Settings → AI tagging → Inbox highlights**.
- Inbox cards show up to three photo thumbnails from a message's attachments, and a small map picture for events with a known place. Postroom makes the pictures itself: the browser never contacts the sender or OpenStreetMap.
- **Track package** on a shipment card opens the carrier's tracking page.
- **Settings → MCP access** lists each connected app with its scopes and last use. Revoke an app or your personal token there. The audit log names these actions.
- Postroom checks OpenPGP signatures on received mail on request, against public keys you add to a mail account in **Edit mailbox**. The reader shows which parts the signature covers.
- The reader shows a contact link next to a sender who is in your address book. **Email** on a contact opens the composer.
- On a phone, the calendar shows a week strip above the Day and 3 days views. Press and hold an empty time to create an event.
- A toast says when the mail import is finished.

### Changed

- The reader says why remote content stays blocked. Postroom learns which server checks your mail from Archive and other folders too, so an empty Inbox no longer stops automatic loading. Review that server in **Edit mailbox**. A new **Authentication** tab in the inspector shows the checks, and the reader marks a Reply-To that differs from From.
- Contacts hide internal Apple fields, and keep them on the server unchanged.
- Toasts on a phone are a thin bar along the bottom that closes on its own.
- Error messages about AI tagging name the settings page.

### Database

- Migrations 0026 to 0029: MCP credential details, the mail server that checks your mail, OpenPGP public keys, and inbox card pictures.

## [0.1.11] - 2026-12-07

### Changed

- Desktop alerts arrive as soon as new mail is ready, over the workspace's live connection. The check every 12 seconds remains as a fallback.
- **Send test** works for desktop devices in **Settings → Notifications → Devices**.
- Two errors now name the page to open: Settings → AI tagging and Settings → Semantic search.

### Added

- `POSTROOM_APPLY_MIGRATIONS=false` keeps a development server that shares a deployed database from changing its schema. Docker Compose also passes `POSTROOM_MCP_REQUEST_LOGS` and this setting to the container.
- Database migrations for inbox card facts and MCP credential details, used by the next releases.

## [0.1.10] - 2026-12-07

### Changed

- After you archive, delete or junk the open message, Postroom opens the message above it, the newer one, instead of the one below. Filing the top message closes the reader.
- Mail lists have the same gap on both sides, and an inbox card shows its unread dot on the sender's avatar. The selection checkbox takes the avatar's place on hover and in select mode.

## [0.1.9] - 2026-12-07

### Added

- Notifications have their own page in Settings, with this device's settings, every device that gets your alerts, and the desktop app's start at login. Send a test to a device or remove it from the list.
- The Android and desktop apps turn notifications on by themselves when you open Postroom, and sign up again when the server lost the device. Turning notifications off on a device keeps them off there.
- Resize the folder list and the message list on a desktop layout by dragging their right edge, or with the arrow keys on the focused edge. Double-click an edge to return to the default width. Postroom remembers the widths in this browser.

### Changed

- New Inbox mail is tagged before you see it. Postroom tags a new message at once and shows it in lists and notifications when its tags are ready, or after 30 seconds without them. Mail without AI tagging and junk are not held.

## [0.1.8] - 2026-12-07

### Changed

- Marking mail read or unread, or starring it, shows at once. The server confirms the change in the background and rolls it back if it fails.
- At most three toasts show at once, stacked behind the newest one at the bottom centre. A new mail action replaces the previous one's toast, so Undo is always for the latest action.
- Toasts are dark on the light interface and lifted in dark mode, so they stand out from the page. On a phone a toast is a narrow bar above the bottom bar.

## [0.1.7] - 2026-12-07

### Added

- Swipe a message left on a phone to archive it, or further to mark it as junk. Long press a message to select it, and pull the list down to refresh.
- Opening a message, a settings section or a contact on a phone slides it in, and Back slides the list back. Reduced motion turns this off.
- An empty inbox shows that you are all caught up. Other empty lists say why they are empty and offer the next step.
- Contacts show a map for each address. Events show OpenStreetMap, Google and Apple Maps buttons and the time until the event.

### Changed

- Each message, file and agenda event sits on its own card, and the interface uses one type, spacing and motion scale throughout.
- Settings on a phone opens as a menu, and each section is its own page. Settings pages fit a phone width.
- The phone tabs fold into a compact top bar that hides while you scroll, and the phone workspace is drawn 8% smaller.
- The phone reader shows the subject first and keeps five actions in its bottom bar. Move opens a sheet.
- Sent lists the recipients instead of your own name, and the confirmation after Send names them too.
- Loading placeholders have the shape of the content that replaces them.
- Dialogs share one surface with their actions in the footer.
- Postroom devices stay signed in across visits.
- The folder sidebar and the phone drawer put every icon on one edge, and only the open mailbox is highlighted.
- Event places are found from looser addresses, without the floor or room.

### Fixed

- Back from a settings section returns to the previous section, not to the page before Settings.
- The mail body lines up with the sender, and the message no longer shows a second scrollbar.
- The default Nextcloud task list is named Tasks instead of `DEFAULT_TASK_CALENDAR_NAME`.

## [0.1.6] - 2026-12-06

### Fixed

- ChatGPT reaches the tools after OAuth. Some MCP clients send their requests to the site root instead of `/mcp`; Postroom now answers an MCP request at `POST /` exactly as at `/mcp`, and the web workspace at `GET /` is unchanged.
- Open email address links in the Postroom composer on Android and desktop.

### Changed

- Server tags build container images. The Android and desktop apps have their own releases and [changelog](CHANGELOG-apps.md).
- The MCP request log also records MCP requests at the site root.

## [0.1.4] - 2026-12-06

### Fixed

- ChatGPT keeps its connection after OAuth. Postroom serves its authorization server metadata at `/.well-known/openid-configuration` too, and its bearer challenge names the metadata of the `/mcp` resource.

### Changed

- The MCP request log records the requested and granted OAuth scopes, never tokens or codes.

## [0.1.3] - 2026-12-06

### Added

- Use the card inbox: mail is grouped by day, and messages that share a tag collapse into one bundle that you can expand. A tag with one message that day shows as an ordinary row.
- Archive a whole day with **Mark all done**. Postroom shows the exact count first, skips starred mail and offers Undo.
- Order your tags in **Settings → Tags & bundles**. When a message has several tags, the highest one decides its bundle. Turn **Group in inbox** off for tags that should never bundle.
- Switch between the card inbox and the classic list from the list header.
- Open the side menu on a phone by swiping from the left edge.
- Edit a message's tags on a phone from a tag sheet.
- See a 3-day calendar view on a phone, and swipe between days.
- Log MCP and OAuth requests without credentials or content. Set `POSTROOM_MCP_REQUEST_LOGS=false` to turn the log off.

### Changed

- The desktop app uses Postroom's top bar as its title bar: traffic lights on macOS, window buttons on the right on Windows and Linux. Drag the bar to move the window.
- Filter by tag, Needs review and the view switch sit in the list header. Compose is a floating button, and the second toolbar row is gone.
- The phone layout runs edge to edge, keeps clear of the notch and gesture bar, and uses 44 px touch targets.
- The OAuth consent page groups permissions by mail, calendar and contacts, marks changes and sending clearly, and checks only read access by default.
- A new user without a mailbox sees **No mailbox connected yet** with a **Connect mailbox** button, and a neutral status bar.

### Fixed

- ChatGPT connects after OAuth. Postroom accepted the sign-in but refused the MCP requests from the ChatGPT origin.
- The page no longer shows a broken layout for a moment while it loads, and the sign-in and consent cards keep their style.
- The desktop app keeps you signed in across restarts in development builds.
- Mail previews and the reader header no longer show system keywords such as `$hasnoattachment`.
- Background sync skips the reserved test hosts that screenshot fixtures use.

## [0.1.2] - 2026-12-06

### Added

- Install Postroom on macOS, Windows, and Linux. Keep Inbox notifications running from the system tray and click an alert to open its message.
- Get notified about new stable desktop versions and install a signed update from the app.
- See stable Android updates and their release notes in Postroom, and install a signed update from the app.

### Changed

- See this device’s notification route in Settings, including Web Push, UnifiedPush, Firebase Cloud Messaging, and the desktop app.
- Find **Change server** in the Android navigation menu.

## [0.1.0] - 2026-12-06

### Added

- Read, search, organize, and send mail across multiple IMAP and SMTP accounts. Use tags, bundles, and optional AI tagging.
- Manage calendars and address books from CalDAV, CardDAV, and Nextcloud. See event locations on a map.
- Search mail, events, and contacts by keyword or meaning. Browse mail attachments in Files and preview images and PDFs.
- Connect an AI client over the Model Context Protocol (MCP) with separate read, write, and send permissions. Supported clients can open read-only MCP Apps views.
- Install the Android app to use your own Postroom server, swipe to file mail, and open new mail from notifications.
- Receive Inbox notifications with browser push or Android UnifiedPush. Android builds can also use Firebase Cloud Messaging.

### Changed

- Manage connected accounts, appearance, notifications, and AI under Settings. Appearance and mail preferences save as you change them.

### Fixed

- Keep inline images out of Files and attachment counts.

### Removed

- Postroom sign-in uses a Postroom password or passkey. Mail provider credentials are only used for connected accounts.

### Security

- Isolate each user's data in PostgreSQL and encrypt provider credentials. Use passkeys or add an authenticator to password sign-in.
- Block remote content in formatted mail by default. Allow it by message or for a verified sender.
