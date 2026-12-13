# Publish a release

This procedure publishes a Postroom release: the server image, the apps for every platform and their update feed. A version tag starts `.github/workflows/release.yml`, which builds and publishes everything.

## Prerequisites

- The changes on `main`, with green checks.
- The repository secrets:

  | Secret | Use |
  | --- | --- |
  | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` | Sign the Android app. The same key lets it install over earlier Postroom apps. |
  | `NSH_UPDATE_KEY` | Sign `latest.json`, which the apps update from. Its public half is `updater.publicKey` in `frontend/nsh.json`. |
  | `MACOS_SIGNING_CERTIFICATE`, `MACOS_SIGNING_PASSWORD` | Sign the macOS app: the Base64 of a `.p12` with the self-signed certificate "Postroom Code Signing", and its password. |

Keep a copy of `NSH_UPDATE_KEY` outside GitHub, such as in a password manager. Installed apps accept only updates signed with this key. A new key needs a new public key in the apps, so the installed apps cannot update to that release.

Keep a copy of the signing certificate there too. It gives the macOS app a signature that names the same certificate in every release, and the release checks that it does. It does not keep the app's keychain items through an update. Without an Apple Team ID, the Keychain ties each item to the exact build, so after an update the app asks you to sign in once. An Apple Developer ID fixes that, and Gatekeeper's warning.

## Procedure

1. Choose the version, such as `0.2.1`.
2. Set it in `backend/Cargo.toml` and `frontend/nsh.json`.
3. In `CHANGELOG.md`, move the **Unreleased** changes under `## [0.2.1] - YYYY-MM-DD`.
4. Add the version's link at the end of `CHANGELOG.md`.
5. Commit the changes to `main`.
6. Push `main`.
7. Tag the commit `v0.2.1`.
8. Push the tag.

A release takes about 25 minutes, and a release candidate takes as long. Tag a release candidate only when the change touches how the release builds, such as the workflow, packaging or native code. A release candidate publishes a pre-release, such as `v0.2.1-rc.1`. Its notes are the version's section of `CHANGELOG.md`, or the **Unreleased** changes before that section exists. The apps never offer a pre-release, and the release builds everything again.

The workflow builds these:

| Output | Details |
| --- | --- |
| Server image | `ghcr.io/karbowiak/postroom`, for amd64 and arm64. A release also moves the `0.2` and `latest` tags. A release candidate gets only its own tag. |
| Android | An APK signed with the Postroom release key. |
| macOS | A `.dmg` for Apple silicon, signed with Postroom's own certificate, not an Apple Developer ID. |
| Windows | An installer and a `.zip`, not signed. |
| Linux | A `.deb`, `.rpm`, AppImage and archive for x86_64 and aarch64, and a Flatpak for x86_64. |
| Web app | `postroom-<version>-web.tar.gz` |
| Update feed | `latest.json` and the archives it names, for a release only. |
| Release notes | The version's section of `CHANGELOG.md`, then how to run and install it. |

The build number is `major × 1000000 + minor × 10000 + patch × 100 + N`. `N` is the release candidate's number, or 99 for a release. Android needs it to grow with every release.

## Verification

1. Check that the workflow run is green.
2. Check that the release lists every app, `latest.json` and `SHA256SUMS`.
3. Run `docker pull ghcr.io/karbowiak/postroom:0.2.1`.
4. In an installed app, choose **Check for updates…**. It offers the new version.

## Recovery

| Symptom | Action |
| --- | --- |
| The workflow stops at "Version" | Make the tag, `backend/Cargo.toml` and `frontend/nsh.json` agree. Give a release its section in `CHANGELOG.md`. |
| A build job fails | Fix it on `main`, then tag a new release candidate. Do not move a published tag. |
| "Update manifest" fails | Check that `NSH_UPDATE_KEY` matches `updater.publicKey`. Restore the key from your copy. |
| "Install nsh" stops with "does not match its pinned SHA-256" | The NSH release's archive changed after it was pinned. Do not update the pin until you know why. Ask the NSH maintainers. |
| "Install nsh" stops with "pins no" | `NSH_VERSION` moved without its lines in `frontend/scripts/nsh.sha256`. Add them from the NSH release. |
| A broken release is out | Publish a new patch release. The apps update to the newest release. |
