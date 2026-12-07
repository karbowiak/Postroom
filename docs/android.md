# Install Postroom on Android

Use the Android app to sign in to a self-hosted Postroom server and receive Inbox notifications.

## Prerequisites

- A phone running Android 8 or later with an up-to-date System WebView or Chrome.
- A Postroom server with an HTTPS address and a certificate that the phone trusts.
- For UnifiedPush, an installed distributor such as [ntfy from F-Droid](https://f-droid.org/packages/io.heckel.ntfy/).
- For Firebase Cloud Messaging (FCM), a compatible APK, Google Play services and an FCM-enabled Postroom server.

## Procedure

### Install and sign in

1. Download `postroom-android.apk` from the [current app release](https://github.com/karbowiak/Postroom/releases/tag/app-latest).
2. Open the APK on your phone.
3. If prompted, allow installs from the app that opened the APK.
4. Open Postroom.
5. Enter your server’s configured HTTPS origin, for example `https://mail.example.com`.
6. Tap **Connect**.
7. Sign in with your Postroom account.

The app checks the Postroom web manifest before saving the address. On Android 17, grant local network access if your HTTPS server is reachable only over your local network. Open the navigation menu and select **Change server** to select another instance. Enable notifications again after you change servers. Android Back goes through the workspace history. When no page remains, the Android menu offers **Change server** and **Close Postroom**.

### Update Postroom

Postroom checks GitHub for stable app releases when the workspace opens. It reuses the result for at least three hours, including for manual checks. Server 0.1.6 or later can show updates from the app feed in the workspace.

1. Open the navigation menu and tap **Check for updates**.
2. Read the release notes when Postroom offers a new version.
3. Tap **Update** to download the APK.
4. If Android opens **Install unknown apps**, turn on **Allow from this source** for Postroom.
5. Return to Postroom.
6. Confirm the update in the Android installer.

Tap **Later** to close the notice for this session. Tap **Skip this version** to hide automatic notices for that version. A manual check can still show a skipped version.

Postroom checks the downloaded APK against the signing certificate of the installed app before opening the Android installer. If the in-app update fails, Postroom opens the release in your browser.

### Turn on UnifiedPush

1. Install and open a UnifiedPush distributor such as ntfy.
2. If the distributor supports a custom server, select its public HTTPS push service in the distributor.
3. Open Postroom. It turns notifications on by itself: allow Android notifications when prompted, and choose a UnifiedPush distributor if Android asks.
4. Open **Settings → Notifications** and check that **This device** shows notifications on.
5. Tap **Send test notification**.

If you turned notifications off on this phone, Postroom leaves them off. Tap **Enable notifications** on the same page to turn them on again.

The distributor receives an encrypted Web Push payload. Both Postroom and the phone need to reach the push service. Postroom requires a public address and HTTPS on port 443 for push endpoints. See [ntfy’s UnifiedPush configuration](https://docs.ntfy.sh/config/#example-unifiedpush) for topic access on a self-hosted ntfy service.

### Use Firebase Cloud Messaging

If the APK and server both support FCM, Postroom uses FCM when the phone has no UnifiedPush distributor. If both routes are available, Postroom starts with UnifiedPush. The **Notification route** row shows which transport is in use. Use **Switch to Firebase Cloud Messaging** or **Switch to UnifiedPush** in that row to change the route.

FCM sends a device token and short notification data through Google. Leave **Show sender and message preview** off to limit that data to a generic alert and delivery identifiers.

### Configure Firebase for your own APK

1. Add an Android app with package ID `io.github.karbowiak.postroom` to your Firebase project.
2. Save its `google-services.json` as the `ANDROID_GOOGLE_SERVICES_JSON` repository secret.
3. Enable the Firebase Cloud Messaging HTTP v1 API for the Firebase project.
4. Create a service account with permission to send FCM messages.
5. Store its JSON key in a file readable by the Postroom process.
6. Set `POSTROOM_FCM_SERVICE_ACCOUNT_FILE` to that file’s path.
7. Restart Postroom.

With Docker, mount the key file read-only and use its container path. See [Configuration](configuration.md) for the variable.

The APK uses the Firebase project in its `google-services.json`. Its server key must belong to that same project. Other self-hosters need their own APK build to use their own Firebase project. UnifiedPush works with either build.

### Sign builds in GitHub Actions

Set all four repository secrets before you push an app tag.

| Secret                      | Value                        |
| --------------------------- | ---------------------------- |
| `ANDROID_KEYSTORE_BASE64`   | Base64-encoded keystore file |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password            |
| `ANDROID_KEY_ALIAS`         | Signing key alias            |
| `ANDROID_KEY_PASSWORD`      | Signing key password         |

Use the same signing key for upgrades. Local builds can use the debug key. See [CI and container releases](ci.md#android-apk).

## Verification

Send a test notification and tap it to open the Inbox. When you get an alert for new Inbox mail, tap it to open the message. Postroom gives AI tagging up to 30 seconds before it releases the alert.

Start on a mail row and swipe partway left to archive or partway right to mark as read. Swipe farther left for Trash or farther right for Junk. The phone pulses as the row reaches a new action and again when you release to run it.

Drag from the left edge of the screen to pull out the navigation menu. Drag it back or tap outside it to close it. A row swipe that starts at the edge opens the menu instead. With gesture navigation, Android reserves a 200 dp strip in the middle of the left edge for the menu while it can open; Back still works from the rest of the left edge and from the right edge.

## Recovery

- If the server check fails, confirm that you entered the direct HTTPS address and that the phone trusts the certificate.
- If the notification settings report no route, install and open a UnifiedPush distributor. Then reopen notification settings.
- If notifications are blocked, open Android’s app settings for Postroom and allow notifications. Try the test again.
- If Android blocks installs from Postroom, look for **Install unknown apps** in Android settings. Allow Postroom and retry the update. If your device policy blocks this setting, ask your administrator.
- If Android reports a signature mismatch, get an APK signed with the same key as your installed app.
- To switch from a local debug build to an official release, uninstall the debug build first. After you install the release, reconnect to your server and enable notifications again.
