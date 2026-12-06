# Postroom

Postroom is a self-hosted workspace for mail, calendars and contacts, with a Model Context Protocol (MCP) interface for AI clients. It runs on Nuxt, Bun and PostgreSQL, and it connects to your own mail and groupware servers.

[Run locally](#run-locally) · [Deploy](#deploy-with-docker-compose) · [Connect an MCP client](#connect-an-mcp-client) · [Documentation](docs/index.md)

[![Postroom inbox in dark mode with a fictional message open](docs/screenshots/mail-dark.png)](docs/index.md#tour)

_The screenshot uses fictional mail. See the [tour](docs/index.md#tour) for calendar, contacts, search and MCP._

## What Postroom does

- **Mail.** Read, search, file and send mail from several mail accounts in one inbox. Postroom uses IMAP and SMTP.
- **Calendar and contacts.** Browse and edit calendars and address books from Nextcloud, CalDAV and CardDAV servers.
- **Search.** Find mail, contacts and events with one search, by keyword or by meaning.
- **MCP.** Give an AI client access through 63 tools, with separate permissions to read, write and send.
- **Tags.** Organize mail with tags and bundles. Optional AI tagging suggests tags for new mail.
- **Users.** Sign in with a Postroom password or a passkey. Add an authenticator for two-step password sign-in. Invite other users.
- **Privacy.** Postroom isolates each user’s local index and encrypts provider passwords. The mail reader blocks external content by default.

Provider presets exist for iCloud, Fastmail, Gmail and Yahoo. AI features work with local Ollama or an OpenAI-compatible provider, and they are optional.

## Run locally

You need [Bun](https://bun.sh) 1.4.4 or later and Docker with Docker Compose.

1. Install the dependencies.

   ```sh
   bun install --frozen-lockfile
   ```

2. Copy the example environment file.

   ```sh
   cp .env.example .env
   ```

3. Set the two database passwords in `.env`. See [Run Postroom locally](docs/install.md#procedure).
4. Start PostgreSQL, apply the migrations, then start the server.

   ```sh
   docker compose up -d --wait postgres
   bun run db:migrate
   bun run dev
   ```

5. Open <http://localhost:3010> and create the first user.
6. Connect a mail account in **Settings → Accounts**. See [Connect your accounts](docs/accounts.md).

## Deploy with Docker Compose

`docker compose up -d --build` builds the production image and starts it with PostgreSQL. The app listens on <http://localhost:3011>.

Version tags publish images for `linux/amd64` and `linux/arm64` to `ghcr.io/karbowiak/postroom`. See [Deploy with Docker Compose](docs/deploy.md) and [image tags](docs/ci.md#images).

Download the signed APK for your server version from [GitHub Releases](https://github.com/karbowiak/postroom/releases). See [Install Postroom on Android](docs/android.md).

Before you move or update an installation, [back up the database and the encryption key together](docs/backup.md).

## Connect an MCP client

The endpoint is `http://localhost:3010/mcp`, with Streamable HTTP.

- For a local client, create a personal token on the **MCP** page of Postroom.
- For a remote client, deploy Postroom on HTTPS and use OAuth.
- Grant only the permissions that the client needs. Read access is separate from write and send access.

See [Connect an MCP client](docs/mcp-connect.md) and [MCP tools and permissions](docs/mcp.md).

## Documentation

The [documentation index](docs/index.md) lists each document.

| Topic   | Documents                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Set up  | [Install](docs/install.md), [Deploy](docs/deploy.md), [Accounts](docs/accounts.md), [Backup](docs/backup.md)                               |
| Use     | [Mail](docs/mail.md), [Calendar and contacts](docs/groupware.md), [Search and AI](docs/search-and-ai.md), [Users](docs/users.md)           |
| MCP     | [Connect a client](docs/mcp-connect.md), [Tools and permissions](docs/mcp.md)                                                              |
| Operate | [Configuration](docs/configuration.md), [Security](docs/security.md), [PostgreSQL](docs/database.md), [Architecture](docs/architecture.md) |
| Develop | [Development](docs/development.md), [CI and releases](docs/ci.md), [Demo and screenshots](docs/demo.md), [Agent guide](AGENTS.md)          |

## Develop

Run all checks before you push:

```sh
bun run check
```

The checks need a running PostgreSQL and the administrator URL in `.env`. The tests create a disposable database and never touch real mail. See [Development](docs/development.md).

Coding agents: read [AGENTS.md](AGENTS.md) first.

## License

[MIT](LICENSE)
