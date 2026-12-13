# Backend development

Use these commands and settings to develop and verify the Rust backend locally.

## Contract

### Entry points

Run Make targets from the project root. Add `ARGS='…'` to pass options to the binary.

| Command | Purpose |
| --- | --- |
| `make cli` | List commands. Pass a subcommand or request its `--help`. |
| `make serve` | Run HTTP, the queue worker and the scheduler in one process. |
| `make dev` | Run the same services with Watchexec restarts on Rust, migration and Cargo file changes. |
| `make cli ARGS='queue:status'` | Count jobs by state in the selected data directory. |
| `make cli ARGS='mail:sync --user operator@example.test --wait --timeout 300'` | Queue IMAP sync and wait up to 300 seconds for its result from a running worker. Jobs continue after the wait times out. |
| `make cli ARGS='cron:run --once'` | Run one scheduler pass and exit. |
| `make cli ARGS='database:migrate'` | Apply server migrations and migrate existing user databases. |

Install Watchexec for `make dev`. For separate processes, use `make cli` with `serve`, `queue:work` and `cron:run`. Share one data directory across the three processes. The queue worker also supervises the IMAP IDLE listeners.

### Services and data

Axum serves HTTP on Tokio. River runs durable jobs in SQLite. SQLx opens the server and per-user databases in write-ahead logging (WAL) mode.

| Path under the data directory | Owner and contents |
| --- | --- |
| `server.sqlite` | User identities, authentication and session state, Activity and the shared River queue. |
| `users/<user-id>/postroom.sqlite` | One user's provider connections, mail and search index, sync state and DAV cache. |
| `master.key` | Local key used to derive encryption keys for stored credentials. |

SQLx applies the server migrations when the store opens. It applies the user migrations when each database opens. River manages its own schema in `server.sqlite`.

### Backup and restore

Stop the server, worker and scheduler. Wait for CLI commands using the same data directory to exit.
Run these commands with existing parents and new destinations outside their source directories.

```sh
make cli ARGS='--data-dir /path/to/data database:backup /path/to/new-backup'
make cli ARGS='--data-dir /path/to/restored-data database:restore /path/to/new-backup'
```

Keep the backup directory private. It contains cached data and the key for any stored credentials.
Start Postroom with `--data-dir /path/to/restored-data` to use the restored databases.

### HTTP contract

The server hosts Scalar at `/docs` and exposes the generated contract at `/openapi.json`. Register HTTP operations with the OpenAPI router (aide's `api_route`). Define request bodies, response bodies and query parameters with Serde and schemars `JsonSchema`. Include authentication, response status codes and errors in the operation metadata.

The session API includes account and admin operations, IMAP setup, indexed mail, mail actions and DAV sync and reads. Disposable Inbox routes use demo bearer tokens. The MCP transport has its own credentials. Use the served contract to find the operations available in the running build.

### Disposable verification

Run the backend unit, integration and acceptance suite from `backend/`.

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

The acceptance suite starts the Cargo-built server and CLI with disposable data directories, synthetic accounts and loopback fixtures. It needs no Python, Docker, external providers or saved credentials. It verifies the published OpenAPI contract by fetching `/openapi.json` from the server.

Use a Cargo test filter for a focused run. For example, `cargo test --locked --test backend_acceptance cli::` runs the CLI scenarios, and `cargo test --locked --test backend_acceptance published_openapi_contract` checks the HTTP contract. [Backend acceptance coverage](../backend/tests/RUST-COVERAGE.md)

Keep manual verification on a separate data directory. Set `POSTROOM_DATA_DIR` to a directory created with `mktemp -d` for that run.

## Defaults

| Setting | Default or use |
| --- | --- |
| `POSTROOM_DATA_DIR` | `data` relative to the binary's working directory. Make runs it from `backend/`. |
| `POSTROOM_BIND`, `POSTROOM_PORT` | HTTP binds to `127.0.0.1:3210`. |
| `POSTROOM_PUBLIC_URL` | Defaults to the loopback HTTP origin. Set it to the external HTTPS origin behind a proxy. Use `http://localhost:3210` for local passkey tests. |
| `POSTROOM_WEB_DIR` | Not set: no web app. Set it to the output directory of `nsh package --target web ApiApp.tsx` to serve the web app at the origin, behind the API. Same as `serve --web`. |
| `POSTROOM_TRUST_PROXY` | `false`. Set it to `true` when a trusted proxy controls forwarded client addresses. |
| `POSTROOM_QUEUE_CONCURRENCY` | Four concurrent jobs per worker. |
| `POSTROOM_PRIVATE_SERVERS` | Comma-separated allowlist of provider hostnames or IPs that can use private addresses. |
| `POSTROOM_PROVIDER_CA_FILE` | Optional PEM bundle of additional provider trust roots. Use the same settings for the CLI and worker. |
| `POSTROOM_AI_ORIGINS` | Comma-separated hosted AI provider origins a user can select. Defaults to Requesty, OpenRouter and OpenAI. |
| `POSTROOM_OLLAMA_ORIGINS` | Comma-separated local Ollama origins. Defaults to port 11434 on `127.0.0.1`, `localhost` and `[::1]`. |
| `POSTROOM_MODEL_CATALOG_URL` | Model prices for hosted AI requests whose provider reports tokens but no cost, after the provider's own model list. Defaults to `https://models.dev/api.json`. Set it empty to use provider lists only. |
| `POSTROOM_NOMINATIM_URL` | Place search for event maps. Defaults to `https://nominatim.openstreetmap.org/search`. |
| `POSTROOM_WEB_PUSH_SUBJECT` | The VAPID contact for Web Push, an `https://` or `mailto:` URL. Defaults to the HTTPS public origin, otherwise `mailto:postmaster@localhost`. |
| `POSTROOM_FCM_SERVICE_ACCOUNT_FILE` | A Firebase service account JSON file. Android push delivery is off without it. |
| `POSTROOM_SLOW_QUERY_MS` | `1000`. A database statement slower than this many milliseconds logs a warning with its SQL, never its values. Sync reads of a large folder take a few hundred milliseconds. Set a lower value to find slow queries. |
| `RUST_LOG` | `info` by default. Tracing emits Postroom events and slow statement warnings only. |

## Failure modes

| Symptom | Action |
| --- | --- |
| HTTP answers but jobs stay queued | Start the worker with `make serve` or `queue:work` on the same data directory. |
| A role cannot lock the data directory | Check for an existing HTTP server, worker or scheduler with that role. |
| The IMAP login check fails | Check the host, TLS mode and provider credentials. For a private provider, check the allowlist and certificate trust. |

## Source

- Commands and startup. [Makefile](../Makefile) · [CLI](../backend/src/cli.rs) · [Server entry point](../backend/src/main.rs)
- Database layout and migration sets. [Storage](../backend/src/storage.rs) · [Migrations](../backend/migrations/)
- API routing and acceptance checks. [HTTP router](../backend/src/api.rs) · [Tests](../backend/tests/)
