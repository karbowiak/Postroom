# Server configuration

This reference lists the Postroom server's settings, its data directory and its processes. Set each setting as an environment variable, or as the command-line option that `postroom-server --help` names.

## Contract

### Processes

`postroom-server serve --all` runs HTTP, the queue worker and the scheduler in one process. To run them apart, start `serve`, `queue:work` and `cron:run` on the same data directory. The queue worker also keeps the IMAP IDLE connections.

Axum serves HTTP. River runs durable jobs in SQLite. The scheduler queues the syncs and backups that are due, and fires calendar alerts when they are due.

SQLite is SQLCipher's build, with the sqlite-vec extension for the search index. Databases are ordinary SQLite files until `POSTROOM_ENCRYPT_DATABASES` encrypts them. [Encrypt the databases](encryption.md)

Before `serve` or `queue:work` starts, the process encrypts or decrypts the databases as `POSTROOM_ENCRYPT_DATABASES` asks. Then it runs the data migrations that a new release needs, such as filling a new index from stored data. The log shows each one with `upgrade`, how far it is and about how long is left. The server answers only after they finish, so a first start after an upgrade can take a few minutes on a large mailbox.

### Web app

With `POSTROOM_WEB_DIR` set, the server serves the web app at its origin, behind the API. A browser that loads one of the app's paths gets `index.html`. Unknown paths under `/api`, `/mcp`, `/oauth`, `/.well-known`, `/live` and `/docs` answer 404. Browsers check `index.html` and `manifest.webmanifest` again on each load. They keep every other file, which has a content-hashed name, for a year. The server also serves `/push-worker.js`, the service worker that shows Web Push notifications.

### Sessions

A sign-in starts a session, which the session cookie holds. The web app, the desktop apps and the Android app all use sessions.

- A session ends when it makes no request for `POSTROOM_SESSION_IDLE_DAYS`.
- A session ends `POSTROOM_SESSION_MAX_DAYS` after its sign-in, however often it is used. Renewal does not extend it.
- After a session ends, the app shows Sign in with "Your session ended."
- Personal MCP tokens and connected OAuth apps are separate credentials. These limits do not apply to them.

Some changes need a proof of identity from the last 10 minutes: passkeys, two-step sign-in, turning on MCP access, a new MCP token, approving an OAuth app, and an administrator's reset links, role changes, disabling and deleting. A sign-in counts as a proof. Otherwise the app asks for the password, with a code when two-step sign-in is on, or a passkey.

A new password needs at least 15 characters, or 8 when the account has a passkey or two-step sign-in, and at most 1,024. The server refuses passwords on its list of common passwords, in any letter case. Existing passwords keep working.

### Data directory

| Path | Contents |
| --- | --- |
| `server.sqlite` | Users, sign-in and session state, notification devices, Activity and the shared job queue. |
| `users/<user-id>/postroom.sqlite` | One user's accounts, mail and search index, sync state, calendars, contacts and alarm schedule. |
| `users/<user-id>/exports/` | The user's data export while it waits for download, encrypted with a key of its own. The user's database holds that key, encrypted with the master key. The server deletes the export 7 days after it is ready. Backups leave it out. [Export your data](export.md) |
| `master.key` | The key that encrypts stored credentials and, when they are encrypted, the databases. A restore needs it, and backups leave it out. `POSTROOM_MASTER_KEY_FILE` keeps it elsewhere. |

The server applies its migrations when it opens a database. [Back up and restore a server](backup.md)

### Backups

Backups run when `POSTROOM_BACKUP_DIR`, `POSTROOM_BACKUP_S3_URL` or both are set. Give every process the same backup settings: the scheduler queues a backup when one is due, and the queue worker runs it. `database:backup --to-configured` runs one at once, while the server runs or not. One backup runs at a time, which `backup.lock` in the data directory holds.

A backup copies each database with SQLite's `VACUUM INTO`, in one read transaction, while the server serves. The copies wait in `.postroom-backup-*` in the data directory, private to the server's user. The data directory needs free space as large as the databases. They become one archive, `postroom-<UTC time>.tar`, with `.age` when `POSTROOM_BACKUP_AGE_RECIPIENT` encrypts it. The archive holds `manifest.json`, `server.sqlite` and `users/<user-id>/postroom.sqlite`. Its manifest records the archive and backup formats, the encryption and its recipients, the master key's ID and each file's SHA-256. It never holds `master.key`, database keys, age identities or storage credentials.

- The directory gets the archive as a temporary file, synced and read back against its SHA-256, then renamed into place.
- S3 gets the archive in 8 MiB parts when it is larger, a few at a time. Each request carries its body's SHA-256 in its SigV4 signature, and a failed request is tried up to 4 more times. A failure aborts the upload. Afterwards the server checks the stored object's size. The object's `x-amz-meta-sha256` holds the archive's SHA-256.
- S3 needs HTTPS with a certificate that the public roots or `POSTROOM_PROVIDER_CA_FILE` trust. Plain HTTP works only to a loopback address.
- After a destination has the new archive, it drops all but its newest `POSTROOM_BACKUP_KEEP` archives. It keeps every other file or object.

A failed backup is tried again an hour later, or after the interval when it is shorter. Settings → System shows each failure by its category, as the log does.

### Logs

Each process writes its log to standard error. `RUST_LOG` sets the level.

Each HTTP response has an `X-Request-Id` header of 16 hexadecimal digits. The log lines of that request show the same ID, as in `request{request_id=… method=PATCH route=/api/…}`. A request that fails in the server, or with a 5xx status, logs one `Request failed` line with its status and failure. At `RUST_LOG=debug`, every other request logs a `Request served` line.

The log lines of a queue job show its ID, kind and attempt, as in `job{job_id=12 kind=sync_imap attempt=1}`. A job that fails logs `Job failed`.

The log names a failure by its category, such as `connection refused`, `TLS certificate rejected: unknown issuer`, `IMAP server rejected the login` or `AI provider returned HTTP 503`. A log line never contains:

- the text of a provider's answer: what an IMAP, SMTP, DAV, AI or push server said;
- the text of a database error, or the values of a slow statement;
- message content, subjects or addresses;
- passwords, tokens, API keys or request bodies;
- the path or query of a request: the line shows its route pattern;
- the message of a panic, unless the message is fixed text.

The one exception is the setup code, which a server without users prints. An error answer to the signed-in user can quote their provider, because the answer is about their own account.

## Defaults

| Setting | Default and use |
| --- | --- |
| `POSTROOM_DATA_DIR` | `data`, relative to the working directory. The container uses `/data`. |
| `POSTROOM_BIND`, `POSTROOM_PORT` | `127.0.0.1` and `3210`. The container binds `0.0.0.0`. |
| `POSTROOM_PUBLIC_URL` | The loopback HTTP origin. Set it to the address browsers and apps use: HTTPS, or HTTP on a loopback address. Use `http://localhost:3210` for local passkey tests. |
| `POSTROOM_TRUST_PROXY` | `false`. Set it to `true` when a proxy on the same host (a loopback address) sets the forwarded client address. |
| `POSTROOM_TRUSTED_PROXIES` | Not set. A comma-separated list of the addresses or networks of proxies on other hosts, such as `10.0.0.0/8` for a cluster's ingress. Their forwarded client address counts, read from the right past each trusted proxy. Without it, every client behind such a proxy shares the proxy's address and its sign-in rate limit. |
| `POSTROOM_SETUP_CODE` | Not set: the server makes a code when it starts without users and prints it in its log. The code the first registration needs, at least 12 letters or digits. Letter case, spaces and hyphens do not count. |
| `POSTROOM_SESSION_IDLE_DAYS` | 30. A session that makes no request for this many days ends. A whole number from 1 to 3650. |
| `POSTROOM_SESSION_MAX_DAYS` | 180. A session ends this many days after its sign-in, however often it is used. A whole number from 1 to 3650. |
| `POSTROOM_WEB_DIR` | Not set: no web app. The output directory of `nsh package --target web ApiApp.tsx`, served at the origin behind the API. The container sets it. |
| `POSTROOM_ENCRYPT_DATABASES` | Not set: each database stays as it is. `true` encrypts the databases with SQLCipher before the server starts, and `false` decrypts them. New mailboxes follow the server database. [Encrypt the databases](encryption.md) |
| `POSTROOM_MASTER_KEY_FILE` | `master.key` in the data directory. The master key's file, such as a mounted secret, to keep the key off the data volume. |
| `POSTROOM_BACKUP_DIR` | Not set. A directory for backup archives, outside the data directory, as an absolute path. The first backup makes it. [Back up and restore a server](backup.md) |
| `POSTROOM_BACKUP_S3_URL` | Not set. A bucket and prefix for backup archives, such as `s3://my-bucket/postroom`. Needs `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. |
| `POSTROOM_BACKUP_S3_ENDPOINT` | Not set: AWS. The HTTPS origin of another S3-compatible service, such as MinIO or Cloudflare R2. It takes the bucket in the path. |
| `POSTROOM_BACKUP_S3_REGION` | `us-east-1`. The bucket's region. Cloudflare R2 takes `auto`. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Not set. The S3 access key. It needs to put, list and delete objects under the prefix. `AWS_SESSION_TOKEN` adds a session token. The log and the app never show them. |
| `POSTROOM_BACKUP_AGE_RECIPIENT` | Not set: archives are not encrypted, and each start logs a warning. A comma-separated list of age public keys (`age1…`) that archives are encrypted to. Post-quantum keys (`age1pq1…`) work too, but not mixed with others. |
| `POSTROOM_BACKUP_INTERVAL_HOURS` | 24. Hours from one scheduled backup to the next. A whole number from 1 to 8760. |
| `POSTROOM_BACKUP_KEEP` | 7. How many archives each destination keeps. A whole number from 1 to 1000. |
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
| A user reports an error | Get the `X-Request-Id` of the failed response, and search the log for `request_id=` followed by it. |
| A process cannot lock the data directory | Stop the other server, worker or scheduler that uses it. |
| The IMAP login check fails | Check the host, the TLS mode and the password. For a private provider, check `POSTROOM_PRIVATE_SERVERS` and the trusted roots. |
| Sign-in from an app fails at the origin check | Set `POSTROOM_PUBLIC_URL` to the address the app uses. |
| The server stops with "POSTROOM_SESSION_IDLE_DAYS must be a whole number of days from 1 to 3650." | Set the setting to a whole number of days in that range, or remove it. The same applies to `POSTROOM_SESSION_MAX_DAYS`. |
| The server stops with "The master key does not open this database" | Put back the master key that encrypted the databases, or set `POSTROOM_MASTER_KEY_FILE` to it. |
| The server stops with "Another Postroom process has the data directory open" | Stop the other server, worker or command, so the databases can be converted. |
| The server stops with "POSTROOM_BACKUP_DIR must be outside the data directory." | Choose a directory on another path, such as a separate volume. The same applies when the data directory is inside it. |
| The server stops with "POSTROOM_BACKUP_S3_ENDPOINT must use HTTPS, except on a loopback address." | Give the endpoint's `https://` origin. For a private certificate authority, set `POSTROOM_PROVIDER_CA_FILE`. |
| Settings → System shows "The scheduled backup is late" | Run the scheduler and the queue worker, with the backup settings: `serve --all`, or `cron:run` and `queue:work`. |
| A backup fails with "S3 returned HTTP 403" | Check the access key, its permissions on the prefix, and `POSTROOM_BACKUP_S3_REGION`. |
| In Kubernetes, the pod restarts during the first start after an upgrade | Give the server time for its data migrations with a startup probe on `/health`, such as `periodSeconds: 2` and `failureThreshold: 150`. The log shows them with `upgrade`. |
| In Kubernetes, the server stops with "invalid value 'tcp://…' for '--port <PORT>'" | A Service named `postroom` sets `POSTROOM_PORT` in its namespace's pods. Set `enableServiceLinks: false` in the pod spec. |

## Source

- Settings and commands: [CLI](../backend/src/cli.rs), [server entry point](../backend/src/main.rs)
- Logs and request IDs: [logging](../backend/src/logging.rs), [failure categories](../backend/src/logging/failure.rs)
- Data directory and migrations: [storage](../backend/src/storage.rs), [migrations](../backend/migrations/)
- Backups: [backup and restore](../backend/src/backup.rs), [backup settings](../backend/src/backup/settings.rs), [online backups](../backend/src/backup/online.rs), [S3](../backend/src/backup/s3.rs)
- Image: [Dockerfile](../Dockerfile)
