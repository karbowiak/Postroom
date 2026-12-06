# Changelog

This changelog records user-visible changes to Postroom. It follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
