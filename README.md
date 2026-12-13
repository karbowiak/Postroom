# Postroom

Postroom is a self-hosted workspace for mail, calendars and contacts. One server syncs your IMAP, CalDAV and CardDAV accounts, and serves the web app and a Model Context Protocol (MCP) endpoint for AI assistants. Apps for macOS, Windows, Linux and Android sign in to it.

![Postroom on macOS: the Inbox with a message open](docs/images/inbox-dark.webp)

| | |
| --- | --- |
| ![The month view of the calendar](docs/images/calendar.webp) | ![A contact card](docs/images/contacts.webp) |
| ![Search across mail, contacts and calendars](docs/images/search.webp) | ![The Catppuccin color scheme](docs/images/theme.webp) |

[What Postroom does, and what it does not do yet](docs/index.md)

## Run the server

```sh
docker run -d --name postroom -p 3210:3210 -v postroom-data:/data \
  -e POSTROOM_PUBLIC_URL=http://localhost:3210 ghcr.io/karbowiak/postroom:latest
```

Open `http://localhost:3210` and register with the setup code from `docker logs postroom`. The first account becomes the administrator. Then add your accounts in Settings → Accounts. [Run a Postroom server](docs/installation.md)

## Install the apps

Download an app from the [releases](https://github.com/karbowiak/Postroom/releases), and sign in with the server's address. The apps and browsers show notifications for new mail and calendar alerts; Android gets them through ntfy. The desktop apps live in the tray and update themselves. [Install and set up the apps](docs/apps.md)

### macOS

1. Open the `.dmg` and drag Postroom to Applications.
2. Remove the quarantine flag that macOS sets on downloaded apps:

   ```sh
   xattr -dr com.apple.quarantine /Applications/Postroom.app
   ```

3. Open Postroom.

The app is not signed with an Apple Developer ID yet, so without step 2 macOS says that Postroom "is damaged and can't be opened". The app is not damaged.

## Develop

```sh
make serve                          # the server, from the project root
cd frontend && nsh run --target macos   # the app, on sample data
```

The server needs Rust and Make. The app needs [Native Shell](https://nsh.dev). [Development](docs/development.md)

## Documentation

- [Overview](docs/index.md): features, limits and every guide
- [Accounts and security](docs/index.md#accounts-and-security) · [Server data directory](docs/configuration.md#data-directory)
- [Run a Postroom server](docs/installation.md) · [Back up and restore](docs/backup.md) · [Encrypt the databases](docs/encryption.md) · [Upgrade](docs/upgrade.md) · [Configuration](docs/configuration.md)
- [Install and set up the apps](docs/apps.md) · [Export your data](docs/export.md)
- [Development](docs/development.md) · [Publish a release](docs/releases.md) · [Documentation style](docs/STYLE.md)
- [Changelog](CHANGELOG.md)
