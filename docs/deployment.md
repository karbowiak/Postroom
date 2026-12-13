# Deployment and updates

This document explains how to run a Postroom server, how a release is built and how the server and the apps update.

## Server

The container image `ghcr.io/karbowiak/postroom` holds the server and the web app for `linux/amd64` and `linux/arm64`. One process runs HTTP, the queue worker and the scheduler. It serves the API, MCP and the web app on port 3210.

```sh
docker run -d --name postroom -p 3210:3210 -v postroom-data:/data \
  -e POSTROOM_PUBLIC_URL=https://mail.example.com ghcr.io/karbowiak/postroom:0.2
```

| Setting | Use |
| --- | --- |
| `/data` | The data directory: databases, `master.key` and stored credentials. Keep it on a volume and back it up. |
| `POSTROOM_PUBLIC_URL` | The origin that browsers and apps use. It must be HTTPS, or HTTP on a loopback address. Sign-in, passkeys and OAuth check it. |
| `POSTROOM_TRUST_PROXY` | Set it to `true` when a trusted reverse proxy sets the forwarded client address. |
| `POSTROOM_WEB_DIR` | The web app's directory. The image sets it to `/usr/share/postroom/web`. |

The image tags are the version (`0.2.0`), the minor version (`0.2`) and `latest`. Release candidates get their version tag only. Other settings are in [Backend development](development.md#defaults).

To run the binary without the image, package the web app with `nsh package --target web ApiApp.tsx` in `frontend/`. Then start `postroom-server serve --all --web <output directory>`.

### Web app

The server serves the web app at its origin, behind the API. A browser that loads one of the app's own paths gets `index.html`. Unknown paths under `/api`, `/mcp`, `/oauth`, `/.well-known`, `/live` and `/docs` stay 404. `index.html` and `manifest.webmanifest` are revalidated on every load. Every other file has a content-hashed name and is cached for a year. [Native Shell hosting](https://nsh.dev/docs/web/#deploy-it)

## Releases

A version tag starts the release workflow (`.github/workflows/release.yml`). Pushes to `main` run the checks in `.github/workflows/ci.yml`. Pull requests run no workflows.

1. Set the version in `backend/Cargo.toml` and `frontend/nsh.json`.
2. In `CHANGELOG.md`, move the **Unreleased** changes under a new `## [X.Y.Z] - YYYY-MM-DD` heading, and add its link at the end.
3. Commit the changes to `main`.
4. Push a tag `vX.Y.Z`.

The workflow builds the image and every app, and publishes a GitHub release with a `SHA256SUMS` file. The version's section of `CHANGELOG.md` opens the release notes. A tag `vX.Y.Z-rc.N` publishes a pre-release, with the version's section or, before it exists, the **Unreleased** changes. The workflow stops when the tag and the two versions do not match, or when a release has no section in `CHANGELOG.md`.

| Output | Build |
| --- | --- |
| Container image | Both architectures on native runners, joined under one tag. |
| Web app | `postroom-<version>-web.tar.gz` |
| Android | An APK signed with the Postroom release key, which installs over earlier Postroom apps. |
| macOS | A universal `.app` in a `.dmg` and a `.zip`, signed ad hoc. |
| Windows | An installer and a `.zip`, not signed. |
| Linux | A `.tar.gz`, AppImage, `.deb` and `.rpm` for x86_64 and aarch64, and a Flatpak bundle for x86_64. |

The build number is `major × 1000000 + minor × 10000 + patch × 100 + N`, where `N` is the release candidate number, or 99 for a release. Android uses it as the `versionCode`, which must grow with every release.

The Android job needs the repository secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. A release also needs `NSH_UPDATE_KEY`, the update key that signs `latest.json`.

## Updates

Pull the new image and start a new container on the same volume. The server applies database migrations when it opens the data directory.

The web app updates with the server. An open tab loads the new version when it reloads.

The apps look for a new release when they start and every six hours, and from **Check for updates…** in the account menu. They ask before they update, with the release's notes. The desktop apps download and install the update themselves, then restart or install when you quit. The Android app opens the new APK's download. [Native Shell app updates](https://nsh.dev/docs/app-updates/)

A release's `latest.json` tells the apps about it. The release workflow signs it with the update key in the repository secret `NSH_UPDATE_KEY`, and the apps accept only a manifest signed with it: its public half is `updater.publicKey` in `frontend/nsh.json`. Pre-releases have no manifest, so the apps do not offer them. Keep a copy of the secret key outside GitHub, such as in a password manager. Without it, a new key needs a new public key in the apps, and installed apps cannot update to that release.
