# Install and set up the apps

This procedure installs a Postroom app, signs it in to your server and turns on its notifications. The apps run on macOS, Windows, Linux and Android. The web app runs in a browser at the server's address.

## Prerequisites

- A Postroom server and its address. [Run a Postroom server](installation.md)
- Your Postroom email and password.
- On Android, for notifications: [ntfy](https://ntfy.sh), from F-Droid or Google Play. Postroom receives its notifications through it.

## Procedure

1. Download the file for your computer or phone from the [releases](https://github.com/karbowiak/Postroom/releases):

   | Platform | File |
   | --- | --- |
   | macOS (Apple silicon) | `postroom-<version>-macos-arm64.dmg` |
   | Windows | `postroom-<version>-windows-x64-setup.exe` |
   | Linux | `.deb`, `.rpm` or `.AppImage` for x86_64 or aarch64, or `.flatpak` for x86_64 |
   | Android | `postroom-<version>-android.apk` |

2. Install the app.
3. Open Postroom.
4. If macOS says that Postroom "is damaged and can't be opened", run `xattr -dr com.apple.quarantine /Applications/Postroom.app`.
5. If Windows SmartScreen stops the installer, choose **More info**, then **Run anyway**.
6. Enter the server's address: the address you open Postroom at in a browser, not your mail server's.
7. Sign in with your Postroom email and password.
8. Open Settings → Notifications.
9. Turn on **Notify me when mail arrives**.
10. Allow notifications when the system asks.

The macOS and Windows apps are not signed by a known developer yet. macOS marks a downloaded app as quarantined and refuses an app without a Developer ID; the command removes the mark. The app is not damaged.

For a server on the same computer, such as `make serve`, enter `127.0.0.1:3210`.

After these steps, the desktop apps work as follows:

- New Inbox mail and calendar alerts show as notifications. Pressing one opens the message or the event.
- The tray shows the unread count. Closing the window keeps Postroom running in the tray, so notifications keep coming. **Keep running in the tray** in Settings → Notifications turns this off.
- **Open Postroom at login** in Settings → Notifications starts Postroom when you log in.
- The apps look for a new release when they start and every six hours. They ask before they update, and show what changed.
- **Check for updates…** in the account menu looks for a new release at once. On macOS it is also in the Postroom menu, and on Windows and Linux in the Help menu.
- The application menu holds what the app can do, with each command's shortcut: About, Settings, New Message, the mail, calendar and contacts pages, search, the folder list, and Reply, Forward, Archive, Junk, Trash, read state and flags for the open or selected message. On macOS it is the menu bar; on Windows and Linux it starts the top bar. **Keyboard Shortcuts** in the Help menu, or `?`, lists every shortcut.

The desktop apps download and install an update themselves. They restart into it, or install it when you quit. The Android app opens the new APK's download.

The apps keep you signed in when you quit and open them again. They keep the sign-in in the system's secure store: the Keychain on macOS, the Credential Manager on Windows, the Secret Service on Linux, and a key in the Android Keystore on Android. Signing out removes it, and so does a session that ends on the server.

On Linux, GNOME Keyring, KWallet and KeePassXC provide the Secret Service. Without one, and in the Flatpak, Postroom asks you to sign in each time it starts.

On macOS, sign in once more after each update. macOS lets only the build that saved the sign-in read it without your login password, and each update is a new build. Postroom does not ask for that password: it shows Sign in, and replaces the saved sign-in when you sign in.

On Android, the switch registers Postroom with ntfy. Notifications then come through ntfy, also with Postroom closed. The server encrypts each one, so ntfy and its server cannot read it. ntfy uses its own server, `ntfy.sh` unless you set another in ntfy. Pressing one opens Postroom at the message or the event.

In a browser, the same switch in Settings → Notifications turns on notifications for that browser. The browser shows them with Web Push while it runs, also with no Postroom tab open. Pressing one opens Postroom at the message or the event. The browser must reach the server at its HTTPS address, or at a loopback address.

Calendar alerts come from each event's alerts, which the event editor sets. Settings → Calendar & contacts holds the alerts that new events start with.

## Verification

1. In Settings → Notifications, press **Send test**. A test notification shows within seconds.
2. Check the status bar at the bottom of the window. It says **Mail live**.

## Recovery

| Symptom | Action |
| --- | --- |
| "No Postroom server answers at …" | Enter the address you open Postroom at in a browser. |
| "This server takes sign-ins only at its own address, its POSTROOM_PUBLIC_URL." | Enter the server's `POSTROOM_PUBLIC_URL`. For `make serve`, that is `127.0.0.1:3210`. |
| "Your session ended. Sign in again to keep working." | Sign in again. A session ends after 30 days without use, and 180 days after its sign-in, unless the server sets other limits. [Sessions](configuration.md#sessions) |
| Sign in shows after an update on macOS | Sign in. Postroom keeps the new sign-in until the next update. |
| Sign in shows each time Postroom starts on macOS | Quit Postroom. In Keychain Access, delete the items named Postroom. Open Postroom and sign in. |
| Sign in shows each time Postroom starts on Linux | Run a Secret Service, such as GNOME Keyring or KWallet. The Flatpak cannot reach one: use the `.deb`, `.rpm` or AppImage. |
| "Confirm it's you" opens during a change | Enter your password, and a code when two-step sign-in is on. Some changes need a sign-in or a confirmation from the last 10 minutes. |
| No notifications on macOS | Turn on notifications for Postroom in System Settings → Notifications. |
| No notifications from `nsh run` on macOS | Use a packaged app. Only a packaged app shows notifications. |
| No notifications on Linux | Run a desktop notification daemon. Most desktops include one. |
| "Your browser blocks notifications from this site." | Allow notifications for the server's address in the browser's site settings. |
| "This browser cannot show notifications from Postroom." | Open Postroom at the server's HTTPS address in a current browser. |
| "Install ntfy (or another UnifiedPush app), then turn this on again." | Install ntfy, then turn on **Notify me when mail arrives** again. |
| "ntfy did not answer." | Open ntfy once, so Android lets it run, then turn the switch on again. |
| No notifications on Android | In ntfy, check that Postroom is listed among its subscriptions. Turn on notifications for Postroom in Android's settings. |
