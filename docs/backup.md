# Back up and restore

This procedure saves a Postroom installation and restores it. A complete backup has two parts: the PostgreSQL database and the encryption key.

The database holds provider passwords in encrypted form. Without the matching key, Postroom cannot read them.

## Prerequisites

- A Docker Compose installation of Postroom. See [Deploy with Docker Compose](deploy.md).
- Shell access to the host.
- For a restore: a PostgreSQL 18 installation with the Postroom roles and extensions.

## Procedure

### Back up

1. Restrict the permissions of new files.

   ```sh
   umask 077
   ```

2. Create the backup directory.

   ```sh
   mkdir -p .data/backups
   ```

3. Set the backup name.

   ```sh
   postroom_backup=".data/backups/postroom-$(date +%Y%m%dT%H%M%S)"
   ```

4. Dump the database. The app can stay online.

   ```sh
   docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$postroom_backup.dump"
   ```

5. Copy the encryption key.

   ```sh
   cp .data/credentials.key "$postroom_backup.credentials.key"
   ```

6. Move both files to storage outside this host.

If a secret manager supplies `POSTROOM_MASTER_KEY`, keep that exact secret with the backup. In that case there is no key file to copy.

### Restore

1. Stop the app.

   ```sh
   docker compose stop postroom
   ```

2. If the PostgreSQL volume is new, start PostgreSQL. Compose creates the roles and extensions.

   ```sh
   docker compose up -d --wait postgres
   ```

3. Restore the dump.

   ```sh
   docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' < "$postroom_backup.dump"
   ```

4. Restore the matching key file.

   ```sh
   cp "$postroom_backup.credentials.key" .data/credentials.key
   ```

5. Start the app.

   ```sh
   docker compose up -d postroom
   ```

## Verification

- `bun run db:status` reports no checksum error and no pending migration.
- You can sign in.
- **Settings → Accounts** shows your accounts, and a manual sync succeeds.
- A restore test on a separate installation succeeds before you rely on the backup.

## Recovery

- **Sync fails with a master key error after a restore.** The key does not match the database. Restore the key from the same backup.
- **The key is lost.** Stored provider passwords and two-step secrets are unreadable. Enter each provider password again in **Settings → Accounts**.
- **`pg_restore` reports missing roles or extensions.** Run `bun run db:provision` with `DATABASE_ADMIN_URL`, then restore again.

## Rules

- A copy of the running PostgreSQL data directory is not a backup. Use `pg_dump`.
- Treat a dump as private. It contains mail, calendars and contacts in readable form.
- If the key file is missing at startup, Postroom creates a new key. The new key cannot read old data.
- A major PostgreSQL upgrade needs `pg_upgrade` or a dump and restore. A new image tag alone is not sufficient.

To change the encryption key, see [Security](security.md#encryption-key-rotation).
