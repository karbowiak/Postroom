# PostgreSQL

This reference describes how Postroom uses PostgreSQL: the layout, the isolation of users, migrations and live updates. For backups, see [Back up and restore](backup.md).

## Contract

### Platform

- Postroom needs PostgreSQL 18 with the pgvector extension.
- One database holds all users.
- The app uses the native `Bun.SQL` driver.
- The app connects as `postroom_app`. This role is not a superuser and cannot bypass row-level security.
- Only provisioning and the tests use the administrator connection.

Provisioning installs the extensions `vector`, `unaccent`, `citext`, `btree_gin`, `pg_trgm` and `pg_stat_statements`.

### Layout

| Schema   | Content                                                                                      |
| -------- | -------------------------------------------------------------------------------------------- |
| `auth`   | Users, encrypted credentials, sessions, passkeys, invites, OAuth data, the audit log         |
| `app`    | Accounts, mailboxes, messages, DAV objects, tags, settings, vectors, work items, live events |
| `queue`  | The background job queue                                                                     |
| `public` | The migration journal and the guarded search function                                        |

### Data and user isolation

- Each table with user data has forced row-level security.
- Each such table has a composite key of user and object.
- The app sets the identity of the user for one transaction only. A pooled connection cannot carry it to the next request.
- A separate search role can read message IDs and search documents only. It cannot read message bodies or credentials.
- The guarded search function returns matching IDs for the current user only.

The code and the database call a user an `account`. The column is `account_id`.

### Search and vectors

- Keyword search uses a weighted full-text index.
- Statement-level triggers keep folder counts. Opening a mailbox does not count its messages again.
- Vectors keep full precision in 16 partitions, split by user.
- A binary index selects candidates for large searches. A full-precision rank follows.

See [Search and AI](search-and-ai.md).

### Connections

- Each app process has a pool of `DATABASE_POOL_SIZE` query connections.
- Each app process has one more connection that listens for notifications.
- The listening connection needs a direct connection or session pooling. Transaction pooling breaks it.

### Live updates

- A change writes a row to `live_events`. PostgreSQL sends a notification when the transaction commits.
- The notification holds the user ID and the event ID only.
- Each app process reads the event rows with the row-level security of that user.
- Only the authenticated browser connections of that user get the event.
- A rollback sends nothing.
- A browser with a working live connection does not poll the data APIs.
- A browser that connects again gets a new snapshot.
- A session change notifies the server too. Revocation closes the live connection immediately.

### Migrations

Migrations are numbered files in `server/database/postgres/`. The build bundles them with the server.

- Startup applies pending migrations in one transaction, under a lock, before background work starts.
- A failure rolls back all pending migrations.
- The journal records the ID, a SHA-256 checksum, the time and the duration of each migration.
- Never change a migration that is applied. Add a new migration.
- There is no down migration. To go back, restore a backup, or add a correcting migration.

`0021_tag_priority` fills missing ranks within each user's row-level security context. It preserves saved ranks and bundle settings.

`0022_mail_triage` adds per-user Archive reviews and batches. Each batch stores at most 100 reviewed copies and a stable action request ID. Maintenance removes expired reviews and old results. The existing mail action history records confirmed moves for Undo.

| Command                | Purpose                                                               |
| ---------------------- | --------------------------------------------------------------------- |
| `bun run db:status`    | Validate the journal and list pending migrations. Read-only.          |
| `bun run db:migrate`   | Apply pending migrations.                                             |
| `bun run db:provision` | Create roles, extensions and the search function. Administrator only. |

A new Compose volume runs provisioning automatically. An existing PostgreSQL installation needs `bun run db:provision` one time.

### System page

**Settings → System** is visible to administrators. It shows:

- PostgreSQL and extension versions, the pool limit and the migration status.
- User count, message count and database size.
- An estimate of storage for each user.
- Database calls of the signed-in user, with failures and timings.
- The state of the job queue.

The storage numbers are estimates. PostgreSQL shares pages between users, so Postroom divides table sizes with planner statistics. The page keeps no SQL text and no parameters.

## Defaults

| Item                          | Default             |
| ----------------------------- | ------------------- |
| PostgreSQL address in Compose | `127.0.0.1:55432`   |
| Database name                 | `postroom`          |
| App role                      | `postroom_app`      |
| Administrator role            | `postroom`          |
| `DATABASE_POOL_SIZE`          | 10                  |
| Data directory in Compose     | `./.data/postgres/` |

## Failure modes

| Error or symptom                                               | Cause and action                                                                 |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `DATABASE_URL must use a non-superuser role without BYPASSRLS` | `DATABASE_URL` uses the administrator role. Use `postroom_app`.                  |
| `Failed to connect`                                            | PostgreSQL is not running. Start it with `docker compose up -d --wait postgres`. |
| A checksum error in `bun run db:status`                        | An applied migration file changed. Restore the original file.                    |
| Keyword search fails on a manual installation                  | The search function is missing. Run `bun run db:provision`.                      |
| Live updates stop behind a pooler                              | The pooler uses transaction mode. Use a direct connection for Postroom.          |

Running more than one app process against one database is not verified. The queue supports it, but the IMAP listeners need review first.

## Source

- Migrations: [`server/database/postgres/`](../server/database/postgres)
- Driver, identity and startup checks: [`server/lib/postgres.ts`](../server/lib/postgres.ts)
- Provisioning: [`.docker/postgres/`](../.docker/postgres) and [`scripts/database.ts`](../scripts/database.ts)
- Live updates: [`server/lib/live-notifications.ts`](../server/lib/live-notifications.ts) and [`server/lib/live-socket.ts`](../server/lib/live-socket.ts)
- System page data: [`server/lib/instance-usage.ts`](../server/lib/instance-usage.ts) and [`server/lib/postgres-info.ts`](../server/lib/postgres-info.ts)
