# Configuration

This reference lists the environment variables that Postroom reads. Users configure providers, AI and preferences in the web interface, not in environment variables.

## Contract

Postroom reads `.env` from the working directory and validates the values at startup. An invalid value stops startup with an error.

### Server

| Variable                            | Default                 | Purpose                                                                                                                                      |
| ----------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`                        | `http://localhost:3010` | The exact origin that browsers use. Must be HTTPS, or HTTP on a loopback host.                                                               |
| `HOST`                              | Set in `.env.example`   | Listen address of a production build. The container image uses `0.0.0.0`.                                                                    |
| `PORT`                              | `3010`                  | Listen port of a production build.                                                                                                           |
| `TRUST_PROXY`                       | `false`                 | `true` makes rate limits use the `X-Forwarded-For` header.                                                                                   |
| `POSTROOM_MCP_REQUEST_LOGS`         | `true`                  | Set to `false` to turn off MCP and OAuth request logs.                                                                                       |
| `POSTROOM_APPLY_MIGRATIONS`         | `true`                  | Set to `false` on a development server that shares a deployed database. It then never changes the schema and logs the migrations it skipped. |
| `DATA_DIR`                          | `.data`                 | Directory for the encryption key file.                                                                                                       |
| `WEB_PUSH_SUBJECT`                  | Empty                   | Contact for push services: a `mailto:` address or an HTTPS URL.                                                                              |
| `POSTROOM_FCM_SERVICE_ACCOUNT_FILE` | Empty                   | Path to a Firebase service account JSON key. An empty value disables Firebase Cloud Messaging.                                               |

`PUBLIC_URL` also sets the passkey domain, the OAuth issuer, and the address in invite and reset links. Use an origin with no path.

Postroom derives the allowed live WebSocket origin from `PUBLIC_URL`. An HTTPS origin also enables HTTP Strict Transport Security for this hostname.

The Firebase service account must belong to the APK’s Firebase project. Mount the key file read-only for a container and set the variable to its path inside the container. See [Configure Firebase for your own APK](android.md#configure-firebase-for-your-own-apk).

Exclude query strings from reverse proxy access logs. Mail frame URLs contain short-lived, single-use tickets.

The `[mcp-http]` lines cover `/mcp`, MCP POSTs at `/`, `/oauth/*` and `/.well-known/*`. Each line includes the method, path, status and duration. The log includes the verified OAuth client ID and recognized MCP method when available. Error responses include a reason.

OAuth entries can include the grant type, revoked token kind, discovery origin category, and requested or granted scope names. Request and response contents stay out of these logs.

`bun run dev` always listens on `127.0.0.1:3010`.

### Database

| Variable                     | Default | Purpose                                                                                                    |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`               | Empty   | Connection for the app. Use the restricted role `postroom_app`.                                            |
| `DATABASE_POOL_SIZE`         | `10`    | Query connections for each app process. Range 1 to 100.                                                    |
| `DATABASE_ADMIN_URL`         | Empty   | Administrator connection. Used for provisioning, tests, first-run verification and the database benchmark. |
| `POSTROOM_DATABASE_PASSWORD` | Empty   | Password that provisioning gives to `postroom_app`.                                                        |

Each app process uses one more connection for live updates. That connection cannot go through a transaction pooler.

### Encryption

| Variable                       | Default | Purpose                                                               |
| ------------------------------ | ------- | --------------------------------------------------------------------- |
| `POSTROOM_MASTER_KEY`          | Empty   | 32-byte key as 64 hex characters. If empty, Postroom uses a key file. |
| `POSTROOM_RETIRED_MASTER_KEYS` | Empty   | Earlier keys, separated by commas. Used during key rotation only.     |

See [Security](security.md#encryption-key-rotation).

### Background work

| Variable                     | Default | Purpose                                                                        |
| ---------------------------- | ------- | ------------------------------------------------------------------------------ |
| `POSTROOM_BACKGROUND_TASKS`  | `true`  | `false` stops queue workers, IMAP listeners and push delivery in this process. |
| `POSTROOM_QUEUE_CONCURRENCY` | `4`     | Jobs that one process runs at the same time. Range 1 to 32.                    |
| `SYNC_ON_START`              | `true`  | `true` queues the work that is due immediately after startup.                  |

`SYNC_ON_START` does not force a full sync. The scheduler queues due work one time each minute in all cases.

The build fixes the list of scheduled tasks. To remove the scheduler too, set `POSTROOM_BACKGROUND_TASKS=false` when you build.

### Outbound servers

| Variable                   | Default | Purpose                                                                    |
| -------------------------- | ------- | -------------------------------------------------------------------------- |
| `POSTROOM_PRIVATE_SERVERS` | Empty   | Private mail and DAV hosts that users can connect to, separated by commas. |

- Before upgrading an older instance, add each private provider host to `POSTROOM_PRIVATE_SERVERS`.
- Enter exact hostnames or IP addresses. Do not add a port or a network range.
- A public server needs no entry.

See [Security](security.md#outbound-servers).

### AI endpoints

| Variable                  | Default                                      | Purpose                                          |
| ------------------------- | -------------------------------------------- | ------------------------------------------------ |
| `POSTROOM_OLLAMA_ORIGINS` | Loopback Ollama on port `11434`              | Ollama origins that users can select.            |
| `POSTROOM_AI_ORIGINS`     | Requesty, Requesty EU, OpenRouter and OpenAI | OpenAI-compatible origins that users can select. |

- Separate origins with commas, for example `http://ollama.internal:11434`.
- When you set `POSTROOM_AI_ORIGINS`, it replaces the default list.
- The Ollama origins are always permitted as OpenAI-compatible endpoints too.
- An Ollama host must also be a loopback, private-network or cluster-service address.
- Set `POSTROOM_OLLAMA_ORIGINS` to change the allowed origins.

See [Search and AI](search-and-ai.md).

### Docker Compose variables

Compose reads these variables from `.env`:

| Variable                     | Default                 | Purpose                                  |
| ---------------------------- | ----------------------- | ---------------------------------------- |
| `POSTROOM_IMAGE`             | `postroom:local`        | App image to run.                        |
| `POSTROOM_PORT`              | `3011`                  | Loopback port of the app.                |
| `POSTROOM_PUBLIC_URL`        | `http://localhost:3011` | Becomes `PUBLIC_URL` in the container.   |
| `POSTROOM_POSTGRES_PORT`     | `55432`                 | Loopback port of PostgreSQL.             |
| `POSTROOM_POSTGRES_PASSWORD` | None, required          | PostgreSQL administrator password.       |
| `POSTROOM_DATABASE_PASSWORD` | None, required          | Password of the app role `postroom_app`. |

Compose passes this fixed list to the app container: `DATABASE_POOL_SIZE`, `SYNC_ON_START`, `TRUST_PROXY`, `POSTROOM_MASTER_KEY`, `POSTROOM_RETIRED_MASTER_KEYS`, `POSTROOM_PRIVATE_SERVERS`, `POSTROOM_OLLAMA_ORIGINS`, `POSTROOM_AI_ORIGINS`, `POSTROOM_QUEUE_CONCURRENCY`, `POSTROOM_BACKGROUND_TASKS`, `POSTROOM_MCP_REQUEST_LOGS`, `POSTROOM_APPLY_MIGRATIONS`, `WEB_PUSH_SUBJECT` and `POSTROOM_FCM_SERVICE_ACCOUNT_FILE`. Each one has the default that this page states. It builds `PUBLIC_URL` and `DATABASE_URL` from the table above.

Compose does not pass other variables. To use one, add it to the `environment` list of the `postroom` service in `docker-compose.yml`.

In Compose, the default Ollama origin is `http://host.docker.internal:11434`.

### Tools and tests

| Variable                     | Used by                       | Purpose                                                             |
| ---------------------------- | ----------------------------- | ------------------------------------------------------------------- |
| `POSTROOM_TEST_ADMIN_URL`    | `bun run test`                | Administrator connection for tests. Overrides `DATABASE_ADMIN_URL`. |
| `POSTROOM_TEST_URL`          | Live checks and profiling     | Running server origin. Default `http://localhost:3010`.             |
| `PLAYWRIGHT_BROWSERS_PATH`   | Chromium locator              | Browser cache directory when no executable is specified.            |
| `PLAYWRIGHT_CHROMIUM`        | Screenshot and browser checks | Path of a Chromium executable.                                      |
| `OLLAMA_HOST`                | `bun run ai:models`           | Ollama address. Default `http://127.0.0.1:11434`.                   |
| `POSTROOM_SKIP_HOOK_INSTALL` | `bun install`                 | `1` skips the Git hook installation.                                |

Pass `--check-csp` to `scripts/screenshots.ts` to record browser policy violations. The command exits with an error if any scenario reports a violation.

## Defaults

With an unchanged `.env.example` and both passwords set:

- The development server listens on <http://localhost:3010>.
- The Compose app listens on <http://localhost:3011>.
- PostgreSQL listens on `127.0.0.1:55432`.
- Background work is on, with 4 parallel jobs in each process.
- Only public mail and DAV servers are permitted.
- Only loopback Ollama and the four preset AI providers are permitted.

## Failure modes

| Startup error                                                                           | Cause                                                           |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `PUBLIC_URL must be an HTTPS origin, or an HTTP loopback origin for local development.` | `PUBLIC_URL` has a path, credentials, or HTTP on a public host. |
| `DATABASE_URL must use a non-superuser role without BYPASSRLS`                          | `DATABASE_URL` uses the administrator role.                     |
| `POSTROOM_MASTER_KEY must be 32 bytes encoded as hex`                                   | The key is not 64 hex characters.                               |
| `Failed to connect`                                                                     | PostgreSQL is not running, or `DATABASE_URL` is wrong.          |

## Source

- Validation and defaults: [`server/lib/config.ts`](../server/lib/config.ts)
- Example file: [`.env.example`](../.env.example)
- Compose services: [`docker-compose.yml`](../docker-compose.yml)
- AI allowlists: [`server/lib/ai-provider.ts`](../server/lib/ai-provider.ts) and [`server/lib/config.ts`](../server/lib/config.ts)
- Private servers: [`server/lib/outbound-servers.ts`](../server/lib/outbound-servers.ts)
