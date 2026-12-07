# Install Postroom on desktop

Use the desktop app to sign in to a self-hosted Postroom server and receive Inbox notifications from the system tray.

## Prerequisites

- A Postroom server with an HTTPS address and a trusted certificate.
- macOS 14 or later, Windows with Microsoft Edge WebView2, or a Linux desktop with WebKitGTK 4.1.
- A Linux desktop with app indicator support if you use the tray.

## Procedure

### Install and choose a server

1. Download the installer for your platform from the [current app release](https://github.com/karbowiak/Postroom/releases/tag/app-latest).
2. On macOS, open the universal `.dmg` and move Postroom to Applications.
3. On Windows, run `postroom-windows-x64.exe`.
4. On Linux, install the `.deb` or mark the `.AppImage` executable and run it.
5. Open Postroom.
6. Enter your configured server origin, such as `https://mail.example.com`.
7. Select **Connect**.
8. Sign in with your Postroom account.

The app checks the Postroom web manifest over the connection you select. To use HTTP, select **Allow HTTP on the local network**. The app allows HTTP only for localhost or a private IP address. Postroom itself accepts an HTTP `PUBLIC_URL` only on loopback. Use HTTPS for a server accessed from a different device. See [Web requests](security.md#web-requests).

To switch instances, select **Change server** from the tray menu. Sign in and enable notifications on the new server.

### Turn on Inbox notifications

1. Open Postroom and sign in. It turns notifications on by itself; allow Postroom notifications in the system prompt if it appears.
2. Open **Settings → Notifications** and check that **Notification route** shows **Postroom desktop**.
3. Select **Send test notification**.

If you turned notifications off in the desktop app, it leaves them off. Select **Enable notifications** on the same page to turn them on again.

The tray keeps the signed-in workspace running after you close its window. Alerts usually arrive within a second or two after new mail is ready. Postroom waits up to 30 seconds for AI tagging and skips mail that you read or moved. If the live connection misses an alert, the app checks for pending alerts every 12 seconds. Pending mail alerts expire one hour after arrival.

To test another installation, select **Send test** in its row under **Devices**. Keep the signed-in desktop app running to receive the test within five minutes.

By default, the alert says new mail arrived. Turn on **Show sender and message preview** to include the sender, subject and snippet. Turn on **Notify while I’m using Postroom** to receive alerts while the window has focus. Signing out disables delivery for the current desktop session.

### Use the window

The workspace header is the window’s title bar. Drag the window by any empty part of the header. Double-click an empty part to maximize the window, or to restore it.

- On macOS, the traffic lights sit at the left end of the header. In full screen, macOS hides them and the header uses that space.
- On Windows, **Minimize**, **Maximize** and **Close** sit at the right end of the header. Snap layouts open with Windows key+Z, not from a hover over **Maximize**.
- On Linux, the same three buttons sit at the right end of the header in the GNOME style. Drag an edge or a corner of the window to resize it.

**Close** hides the window to the tray, like the system close button. The sign-in page has the same drag area and buttons at the top of the window. The server setup window keeps the system title bar.

The integrated title bar needs Postroom server 0.1.3 or later. An older server shows no window buttons on Windows and Linux.

### Use the tray

- Close the workspace window to keep running in the tray.
- Click the icon or select **Open Postroom** to restore the window. Use the menu on Linux desktops that reserve tray clicks for the menu.
- Select **Start at login** to open Postroom in the background when you sign in to your computer. The same switch is in **Settings → Notifications → Desktop app**. A login start shows only the tray icon, with no window.
- On macOS, Postroom has no Dock icon while none of its windows are open. The icon returns when you open the window.
- The workspace window reopens at the size and position it had when you quit Postroom, maximized or full screen if it was.
- Select **Quit Postroom** to stop the app and its desktop alerts.

On macOS, the tray shows the Inbox unread count. Depending on the desktop, the count also appears in the Dock, taskbar or tray tooltip.

### Install an update

Postroom checks for stable app releases on launch and every three hours. The update window shows the app version and notes from the app changelog. Select **Install and restart** to verify and install the new release. Select **Later** to continue using the current version.

### Build locally

1. Install Rust and [Tauri’s system prerequisites](https://v2.tauri.app/start/prerequisites/).
2. Run `bun install --frozen-lockfile` in the Postroom checkout.
3. With the Nuxt dev server already running, run `bun tauri dev` in a separate terminal.
4. For a server at `http://127.0.0.1:3010`, enable HTTP for the local network in the setup window.
5. On macOS, run `APPLE_SIGNING_IDENTITY=- bun tauri build --bundles app` to build an ad-hoc-signed app.

The desktop CLI builds the shell and the server setup screen. It does not start a Nuxt server or build the web application. The local macOS app lands at `src-tauri/target/release/bundle/macos/Postroom.app`.

On macOS, a `bun tauri dev` build stores the workspace’s cookies and site data in a separate named WebKit profile. WebKit keeps cookies on disk only for a bundled app, so without that profile each restart of the dev build signs you out. A built app uses the default profile and does not share sign-in with a dev build.

### Sign builds in GitHub Actions

macOS builds use an ad-hoc signature until you configure Developer ID signing and notarization. Windows builds ship without an Authenticode signature until you supply a code-signing certificate.

1. Export a Developer ID Application certificate with its private key as a password-protected `.p12` file.
2. Generate an app-specific password for the Apple account used to notarize Postroom.
3. Set all five Apple repository secrets in the table.
4. Export a Windows code-signing certificate and private key as a password-protected `.pfx` file.
5. Set both Windows repository secrets in the table.

| Secret                         | Value                                               |
| ------------------------------ | --------------------------------------------------- |
| `APPLE_CERTIFICATE`            | Base64-encoded Developer ID Application `.p12` file |
| `APPLE_CERTIFICATE_PASSWORD`   | Password for the `.p12` file                        |
| `APPLE_ID`                     | Apple account used for notarization                 |
| `APPLE_PASSWORD`               | App-specific password                               |
| `APPLE_TEAM_ID`                | Apple Developer team ID                             |
| `WINDOWS_CERTIFICATE`          | Base64-encoded `.pfx` file with private key         |
| `WINDOWS_CERTIFICATE_PASSWORD` | Password for the `.pfx` file                        |

The workflow imports the Windows certificate into the runner’s current-user certificate store and timestamps the installer signature. A certificate held by an external signing service needs a different signing step. Set the complete group of secrets for a platform or leave the group empty. Use matching certificates for later builds. See [CI and container releases](ci.md#desktop-installers).

### Sign updater artifacts

1. Run `bun tauri signer generate -w <path-outside-this-checkout>` to create an updater key pair.
2. Set `TAURI_SIGNING_PRIVATE_KEY` to the contents of the private key file.
3. Set `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to the password for that key.
4. Set `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` to the contents of the `.pub` file.
5. Commit the public key and keep a backup of the private key.

The updater signature is separate from the macOS and Windows installer signatures. An ad-hoc-signed macOS app can install signed updater artifacts. Notarization affects Gatekeeper checks and does not replace the updater signing key.

## Verification

Close the app window with notifications enabled. Check that a new unread Inbox message creates one system notification. Select the notification to restore the window and open the message. On Windows, select it while the toast is on screen. Windows can stop reporting clicks after moving the toast into Notification Center.

## Recovery

- If server verification fails, check the address and the certificate. Connect directly to the configured origin.
- If notifications stay quiet, check system notification settings and send a test. Keep Postroom running in the tray.
- Check the release notes for the installer’s signature status if your operating system warns about the publisher.
