# App changelog

This changelog records changes to the Postroom Android and desktop apps. The [server changelog](CHANGELOG.md) covers the web workspace and the combined releases through 0.1.4.

## [Unreleased]

## [0.1.7] - 2026-12-07

### Added

- Android and desktop turn notifications on by themselves when you open Postroom, and sign up again if the server lost the device. Android asks for permission once and uses ntfy when it is installed. Turning notifications off on a device keeps them off there.
- Desktop: turn **Start at login** on or off in **Settings → Notifications → Desktop app** as well as in the tray menu. A login start opens Postroom in the background with only its tray icon.

### Changed

- Desktop on macOS: Postroom has no Dock icon while none of its windows are open.

### Fixed

- Desktop on macOS: notifications, including **Send test notification**, show while Postroom is the active app. macOS hid them before.
- Desktop: the workspace window reopens at the size and position it had when you quit Postroom.

## [0.1.6] - 2026-12-06

### Changed

- Android and desktop use a dedicated update feed and have their own release notes.

### Fixed

- Open mail links in the system browser on Android and desktop. Open email address links in the Postroom composer.

## [0.1.4] - 2026-12-06

- Last version with a combined server and app build. See the [combined changelog](CHANGELOG.md#014---2026-12-06).
