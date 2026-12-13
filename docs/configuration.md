# Server configuration

This reference lists the Postroom server's settings, its data directory and its processes. Set each setting as an environment variable, or as the command-line option that `postroom-server --help` names.

## Contract

### Processes

`postroom-server serve --all` runs HTTP, the queue worker and the scheduler in one process. To run them apart, start `serve`, `queue:work` and `cron:run` on the same data directory. The queue worker also keeps the IMAP IDLE connections.

Axum serves HTTP. River runs durable jobs in SQLite. The scheduler queues the syncs that are due, and fires calendar alerts when they are due.

SQLite is SQLCipher's build, with the sqlite-vec extension for the search index. Databases are ordinary SQLite files until `POSTROOM_ENCRYPT_DATABASES` encrypts them. [Encrypt the databases](encryption.md)

Before `serve` or `queue:work` starts, the process encrypts or decrypts the databases as `POSTROOM_ENCRYPT_DATABASES` asks. Then it runs the data migrations that a new release needs, such as filling a new index from stored data. The log shows each one with `upgrade`, how far it is and about how long is left. The server answers only after they finish, so a first start after an upgrade can take a few minutes on a large mailbox.

### Web app

With `POSTROOM_WEB_DIR` set, the server serves the web app at its origin, behind the API. A browser that loads one of the app's paths gets `index.html`. Unknown paths under `/api`, `/mcp`, `/oauth`, `/.well-known`, `/live` and `/docs` answer 404. Browsers check `index.html` and `manifest.webmanifest` again on each load. They keep every other file, which has a content-hashed name, for a year. The server also serves `/push-worker.js`, the service worker that shows Web Push notifications.

### Data directory

| Path | Contents |
| --- | --- |
| `server.sqlite` | Users, sign-in and session state, notification devices, Activity and the shared job queue. |
| `users/<user-id>/postroom.sqlite` | One user's accounts, mail and search index, sync state, calendars, contacts and alarm schedule. |
| `master.key` | The key that encrypts stored credentials and, when they are encrypted, the databases. A restore needs it, and backups leave it out. `POSTROOM_MASTER_KEY_FILE` keeps it elsewhere. |

The server applies its migrations when it opens a database. [Back up and restore a server](backup.md)

## Defaults

| Setting | Default and use |
| --- | --- |
| `POSTROOM_DATA_DIR` | `data`, relative to the working directory. The container uses `/data`. |
| `POSTROOM_BIND`, `POSTROOM_PORT` | `127.0.0.1` and `3210`. The container binds `0.0.0.0`. |
| `POSTROOM_PUBLIC_URL` | The loopback HTTP origin. Set it to the address browsers and apps use: HTTPS, or HTTP on a loopback address. Use `http://localhost:3210` for local passkey tests. |
| `POSTROOM_TRUST_PROXY` | `false`. Set it to `true` when a proxy on the same host (a loopback address) sets the forwarded client address. |
| `POSTROOM_TRUSTED_PROXIES` | Not set. A comma-separated list of the addresses or networks of proxies on other hosts, such as `10.0.0.0/8` for a cluster's ingress. Their forwarded client address counts, read from the right past each trusted proxy. Without it, every client behind such a proxy shares the proxy's address and its sign-in rate limit. |
| `POSTROOM_SETUP_CODE` | Not set: the server makes a code when it starts without users and prints it in its log. The code the first registration needs, at least 12 letters or digits. Letter case, spaces and hyphens do not count. |
| `POSTROOM_WEB_DIR` | Not set: no web app. The output directory of `nsh package --target web ApiApp.tsx`, served at the origin behind the API. The container sets it. |
| `POSTROOM_ENCRYPT_DATABASES` | Not set: each database stays as it is. `true` encrypts the databases with SQLCipher before the server starts, and `false` decrypts them. New mailboxes follow the server database. [Encrypt the databases](encryption.md) |
| `POSTROOM_MASTER_KEY_FILE` | `master.key` in the data directory. The master key's file, such as a mounted secret, to keep the key off the data volume. |
| `POSTROOM_QUEUE_CONCURRENCY` | 4 jobs at a time per worker. |
| `POSTROOM_PRIVATE_SERVERS` | Not set. A comma-separated list of provider hosts or IP addresses that may use private addresses. |
| `POSTROOM_PROVIDER_CA_FILE` | Not set. A PEM bundle of more trusted roots for providers. Give the CLI and the worker the same one. |
| `POSTROOM_AI_ORIGINS` | Requesty, OpenRouter and OpenAI. A comma-separated list of hosted AI origins that users can choose. |
| `POSTROOM_OLLAMA_ORIGINS` | Port 11434 on `127.0.0.1`, `localhost` and `[::1]`. A comma-separated list of local Ollama origins. |
| `POSTROOM_MODEL_CATALOG_URL` | `https://models.dev/api.json`. Prices for AI requests whose provider reports tokens but no cost. Empty: provider lists only. |
| `POSTROOM_NOMINATIM_URL` | `https://nominatim.openstreetmap.org/search`. The place search for event maps. |
| `POSTROOM_WEB_PUSH_SUBJECT` | The HTTPS public origin, else `mailto:postmaster@localhost`. The contact in Web Push requests, an `https:` or `mailto:` URL. |
| `POSTROOM_FCM_SERVICE_ACCOUNT_FILE` | Not set: no Firebase Cloud Messaging (FCM). A Firebase service account JSON file for Android push. |
| `POSTROOM_SLOW_QUERY_MS` | 1000. A database statement slower than this logs a warning with its SQL, never its values. |
| `RUST_LOG` | `info`. The log level of Postroom's events and slow statement warnings. |

Each user sets their own preferences in the app, such as default calendars, default alerts and the alert time zone.

## Failure modes

| Symptom | Action |
| --- | --- |
| HTTP answers but jobs stay queued | Run the worker: `serve --all`, or `queue:work` on the same data directory. |
| A process cannot lock the data directory | Stop the other server, worker or scheduler that uses it. |
| The IMAP login check fails | Check the host, the TLS mode and the password. For a private provider, check `POSTROOM_PRIVATE_SERVERS` and the trusted roots. |
| Sign-in from an app fails at the origin check | Set `POSTROOM_PUBLIC_URL` to the address the app uses. |
| The server stops with "The master key does not open this database" | Put back the master key that encrypted the databases, or set `POSTROOM_MASTER_KEY_FILE` to it. |
| The server stops with "Another Postroom process has the data directory open" | Stop the other server, worker or command, so the databases can be converted. |
| In Kubernetes, the pod restarts during the first start after an upgrade | Give the server time for its data migrations with a startup probe on `/health`, such as `periodSeconds: 2` and `failureThreshold: 150`. The log shows them with `upgrade`. |
| In Kubernetes, the server stops with "invalid value 'tcp://…' for '--port <PORT>'" | A Service named `postroom` sets `POSTROOM_PORT` in its namespace's pods. Set `enableServiceLinks: false` in the pod spec. |

## Source

- Settings and commands: [CLI](../backend/src/cli.rs), [server entry point](../backend/src/main.rs)
- Data directory and migrations: [storage](../backend/src/storage.rs), [migrations](../backend/migrations/)
- Image: [Dockerfile](../Dockerfile)
