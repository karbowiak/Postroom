# PostgreSQL

Postroom uses PostgreSQL 18, pgvector and Bun's native `Bun.SQL` driver. One database holds all accounts. The runtime connects as `postroom_app`, a non-superuser role without `BYPASSRLS`. Administrative credentials are used only by explicit provisioning and disposable database tests.

## Local setup

For a new checkout, copy `.env.example` to `.env`. Set separate random hex values for `POSTROOM_POSTGRES_PASSWORD` and `POSTROOM_DATABASE_PASSWORD`, and use those same values in `DATABASE_ADMIN_URL` and `DATABASE_URL` respectively.

```sh
bun install --frozen-lockfile
docker compose up -d --wait postgres
bun run db:migrate
bun run dev
```

PostgreSQL listens on loopback port 55432 by default. The dev app uses 3010; the Compose production app uses 3011. `docker compose up -d --build` builds and starts the production app. Both configurations use the same PostgreSQL database unless you change their URLs.

Fresh Compose volumes provision the application role, guarded search helper and extensions automatically. For an existing PostgreSQL volume, run `bun run db:provision` with `DATABASE_ADMIN_URL` and `POSTROOM_DATABASE_PASSWORD` before starting the app. The runtime never needs the admin URL.

## Data and account isolation

- `auth` stores the account registry, encrypted provider credentials, sessions, OAuth grants and push subscriptions.
- `app` stores messages, folders, DAV collections/objects, tags, preferences, embeddings, queues, leases and live events.
- Every account-owned table has a composite account/object key and forced row-level security. Account identity is set transaction-locally, so returning a connection to the pool cannot carry a user's context into another request.
- Mailbox counters are maintained by statement-level triggers. Folder lists and ordinary mailbox pagination use those counters rather than recounting messages.
- Weighted full-text search uses a GIN index. A non-login search role can select only account IDs, message IDs and search documents; its guarded function returns matching IDs for the current account. It cannot read message bodies or credentials.
- Embeddings retain their full float32 values in 16 account-hash partitions. Large searches use a binary HNSW candidate index and full-precision cosine reranking; small filtered sets use exact cosine distance. Candidate selection is approximate.
- Queue workers claim rows with `FOR UPDATE SKIP LOCKED`, use ownership tokens and expiring leases, and reject stale acknowledgements.
- Foreign-key indexes cover queue, vector, draft and arrival references, so cascading cleanup can find dependent rows without repeatedly scanning their tables. Large embedding backfills return a count and cursor from PostgreSQL rather than transferring every inserted ID to JavaScript.

`DATABASE_POOL_SIZE` defaults to 10 query connections per app process. Live updates use one additional dedicated `LISTEN` connection per process. Use a direct PostgreSQL connection or session pooling for this connection; transaction pooling cannot preserve a subscription. Multiple app processes and command-line tools can each have a pool.

## Live updates

Inserting an account's `live_events` row emits a PostgreSQL notification at commit. Its payload contains only the account and event IDs. Each Nitro process listens once, batches the notified IDs by account, and reads the actual event rows with that account's forced row-level security. Only authenticated sockets belonging to that account receive its events and snapshots. Session changes notify the server too, so revocation does not wait for a polling interval.

Event IDs are looked up directly: sequence IDs can commit out of order, so delivery never assumes that a higher ID proves all lower IDs have committed. Rollbacks emit no notifications. Reconnecting a database listener or browser triggers fresh account snapshots and query reconciliation. Bursts are bounded and coalesced, slow clients are disconnected, and snapshot work is shared across an account's tabs with at most four accounts processed concurrently.

Pinia holds the connection/subscription state; Pinia Colada owns account-scoped query data. Status snapshots update its cache directly, while mail and DAV changes invalidate the relevant active queries. Healthy browsers do not poll data APIs. System and AI-usage panels subscribe to private snapshots and are sampled on the backend every 30 seconds only while visible; active work also gets a server-side liveness check. Hidden tabs defer fetches and reconcile on return. A slow frontend fallback runs only when the live connection is unavailable. Session renewal and WebSocket heartbeats are independent of data refresh.

Connection membership is indexed by account and session, so event delivery and revocation inspect only the affected clients. Closed-connection callbacks cannot remove or operate on a newer connection that reuses the same transport ID.

Sign-out pauses live recovery and cancels pending session renewal before revoking the session, avoiding competing redirects. If the sign-out request fails, live updates resume and revalidate the session.

AI usage records and their live notifications commit together. Usage persistence is independent of the inference outcome: a telemetry failure is logged without retrying a successful model call or replacing its original error. Day/month totals share one indexed aggregate, and hourly account maintenance removes history older than 90 days.

Notifications work across app processes. Queue leases also protect work claims, but coordination of IMAP listeners and the full background-worker lifecycle still needs review before running multiple app replicas.

## Persistent storage and backups

Compose mounts `.data/postgres/` at `/var/lib/postgresql` using PostgreSQL 18's versioned data directory. `.data/credentials.key` is the application's AES-256-GCM key unless `POSTROOM_MASTER_KEY` supplies it externally. The app container mounts `.data/` but cannot access its nested PostgreSQL directory.

Back up the database **and the matching encryption key**. A live logical backup is supported by [`pg_dump`](https://www.postgresql.org/docs/18/app-pgdump.html); copying PostgreSQL's running data directory is not a substitute. For a local Compose installation using the key file:

```sh
umask 077
mkdir -p .data/backups
postroom_backup=".data/backups/postroom-$(date +%Y%m%dT%H%M%S)"
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$postroom_backup.dump"
cp .data/credentials.key "$postroom_backup.credentials.key"
```

If a secret manager supplies `POSTROOM_MASTER_KEY`, preserve that exact secret with the backup instead. Treat dumps as private: messages and other account data are present even though provider credentials are encrypted.

Restore into a prepared PostgreSQL installation with the same bootstrap roles and extensions. Stop the app first, restore the dump with `pg_restore`, restore the matching key, then run `bun run db:status` and restart the app. Test the restoration on a separate installation before relying on the backup. Major PostgreSQL upgrades require `pg_upgrade` or dump/restore; changing the image's major tag alone is insufficient.

## Migrations

Numbered migration definitions live under `server/database/postgres/` and are bundled with Nitro. The journal records IDs, SHA-256 checksums, timestamps and durations. Startup takes an advisory transaction lock, checks the existing history, and applies pending migrations atomically before starting background work. A failure rolls back the batch. Never change applied SQL; append a migration instead.

```sh
bun run db:status    # Read-only history/checksum validation
bun run db:migrate   # Apply pending migrations
bun run db:provision # Explicit admin-only role/extension bootstrap
```

## Settings → System

The panel refreshes automatically every 30 seconds while visible. It shows PostgreSQL and extension versions, the Bun.SQL connection-pool limit, schema migrations and the signed-in account's database activity.

Storage is an estimate for the current account: application data, ordinary indexes, vectors/vector indexes and account/session data. PostgreSQL shares physical pages, so exact physical bytes cannot be assigned to individual accounts. The estimate apportions table/index sizes using account-filtered query-planner row estimates and relation statistics. Indexed existence probes exclude empty tables; `EXPLAIN` is used without `ANALYZE`, so it does not execute a full content scan. Estimates are cached for five minutes per account, with bounded concurrency and cache size. They can lag behind new data or be less accurate when account row sizes differ; system overhead and WAL are excluded. Message, contact and calendar counts are also account-scoped.

Database call counts, failures, active/peak concurrency and round-trip timings are tracked in memory by the application for each account, including its background work. Timing includes pool/transaction waits and database round trips; it is not PostgreSQL's internal execution time. Counters restart with the process and describe the instance answering the request. Unattributed authentication/provisioning calls are excluded. No SQL text, parameters, provider credentials or connection URLs are retained. Tracking adds no database queries or writes. Database-wide cache, transaction and connection counters are omitted because PostgreSQL does not isolate them by application account.

Compose also preloads `pg_stat_statements` and enables I/O timing for operator profiling. Those statistics are grouped by database role rather than Postroom account, so their totals are not presented as personal usage. The panel requires no elevated monitoring role and never resets counters. See the official [statistics reference](https://www.postgresql.org/docs/18/monitoring-stats.html) and [pg_stat_statements reference](https://www.postgresql.org/docs/18/pgstatstatements.html).

## Testing and profiling

`bun run test` requires `DATABASE_ADMIN_URL` (or `POSTROOM_TEST_ADMIN_URL`) and `POSTROOM_DATABASE_PASSWORD`. The suite creates a uniquely named disposable database, uses synthetic account data, and drops only that database afterward. Real mail is never the default test fixture. CI starts its own PostgreSQL container.

```sh
bun run db:benchmark -- --rows 2000000 --accounts 100
bun run db:profile
```

The benchmark explicitly creates and removes a disposable synthetic database. Profiling explicitly opts into the configured database and runs `EXPLAIN ANALYZE` in a read-only transaction without printing message content. For ongoing tuning, use query statistics and representative warm/cold plans; small synthetic fixtures are not production throughput guarantees.

The initial database conversion has finished. Its private verification report remains at `.data/postgres-import-report.json`; the retired databases and importer are no longer part of the installation.
