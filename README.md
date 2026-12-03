# Postroom

Postroom is a self-hosted webmail, calendar and contacts workspace with an authenticated Model Context Protocol (MCP) interface. It runs on Nuxt/Nitro, Bun and PostgreSQL. Bring your own mail and groupware servers; no Google Workspace account is required.

[Run locally](#run-locally) · [Synthetic demo](docs/demo.md) · [Connect an MCP client](#connect-an-mcp-client) · [Documentation](#documentation)

[![Postroom inbox in dark mode with a fictional message open](docs/demo-screenshots/mail-dark.png)](docs/demo.md#example-captures)

_The screenshot uses fictional mail. See [light and dark captures of Mail, Calendar and Contacts](docs/demo.md#example-captures)._

## What you can do

- **Mail:** Read, search and organize your mail in a three-pane inbox. Compose, reply and manage drafts, tags and bundles. Connect over IMAP and SMTP.
- **Calendar and contacts:** Browse and edit calendars and address books using CalDAV and CardDAV or Nextcloud.
- **Search and MCP:** Search your local index from the web UI or let an authorized MCP client work with your account. Optional local Ollama adds semantic mail search and classification.

## Run locally

You need Bun (the version is pinned in `package.json`) and Docker Compose for the PostgreSQL 18 database with pgvector.

```sh
bun install --frozen-lockfile
# Only for a new checkout. Do not overwrite an existing .env.
cp .env.example .env
```

Set separate random admin and application passwords and matching database URLs in `.env`, then run:

```sh
docker compose up -d --wait postgres
bun run db:migrate
bun run dev
```

Open <http://localhost:3010>. For a real setup, enter your IMAP server and account details. Set outgoing mail in **Settings → Mail → Connections** and set up CalDAV/CardDAV or Nextcloud in **Settings → Groupware**. For a demo with no real provider credentials, follow the [synthetic demo guide](docs/demo.md) instead.

Ollama is **optional**. If you want local classification and semantic search, start Ollama and run `bun run ai:models postroom-d3:4k postroom-embedding:4k`. See [operations](docs/operations.md#mail-actions-and-composing) for the corresponding settings.

## Docker Compose

Once `.env` is configured, `docker compose up -d --build` runs the full stack. The Compose app defaults to <http://localhost:3011>. Prebuilt AMD64 and ARM64 images and private-registry instructions are documented under [container releases](docs/ci.md#images).

Before moving or restoring an instance, [back up PostgreSQL and the credential encryption key together](docs/database.md#persistent-storage-and-backups). See [operations](docs/operations.md#docker-compose) for settings, persistent volumes and existing database setup.

## Connect an MCP client

The local endpoint is `http://localhost:3010/mcp` (Streamable HTTP). Use an account-specific token from Postroom's **MCP** page for a local client. For a remote client, deploy behind HTTPS with `PUBLIC_URL` set to the external origin and use OAuth. Authorize only the scopes the client needs. Read access is separate from scopes for writing or sending mail, editing calendars and changing contacts.

See the [MCP guide](docs/MCP.md) for available operations and [connection details](docs/operations.md#connect-an-mcp-client) for setup and verification.

## Documentation

| Guide                                             | What it covers                                                                      |
| ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [Synthetic demo and screenshots](docs/demo.md)    | Capture the real UI with fictional data, in light or dark mode.                     |
| [Operations and architecture](docs/operations.md) | Providers, background jobs, notifications, search, mail workflows and verification. |
| [Database operations](docs/database.md)           | PostgreSQL, account isolation, backups, migrations and diagnostics.                 |
| [MCP workflows](docs/MCP.md)                      | Mail, calendar and contacts tools, scopes and DAV capabilities.                     |
| [CI and container releases](docs/ci.md)           | GitHub Actions, checks, Git hooks and container images.                             |

## Verification

Run `bun run typecheck` to check types. With a disposable PostgreSQL instance configured, run `bun run test` for the test suite. See the [verification reference](docs/operations.md#verification) for the full check matrix and the difference between synthetic tests and optional live provider checks.
