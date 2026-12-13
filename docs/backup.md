# Back up and restore a server

This procedure copies a Postroom server's data to a backup directory, and restores a server from one. A backup holds the databases and `master.key`, the key to your stored credentials.

## Prerequisites

- A server that runs in a container named `postroom` on the volume `postroom-data`. [Run a Postroom server](installation.md)
- A `backups` directory on the host that the container's user, uid 10001, can write: `mkdir backups && sudo chown 10001 backups`. Keep it private.

A backup or restore writes a new directory. Its name must not exist yet.

## Procedure

To back up:

1. Stop the server: `docker stop postroom`.
2. Copy the data into a new directory in `backups`:

   ```sh
   docker run --rm -v postroom-data:/data -v "$PWD/backups":/backups \
     ghcr.io/karbowiak/postroom database:backup /backups/2026-12-13
   ```

3. Start the server: `docker start postroom`.

To restore:

1. Stop the server: `docker stop postroom`.
2. Restore the backup into a new data directory in `backups`:

   ```sh
   docker run --rm -v "$PWD/backups":/backups \
     ghcr.io/karbowiak/postroom --data-dir /backups/restored database:restore /backups/2026-12-13
   ```

3. Remove the old container: `docker rm postroom`.
4. Start a new container with `-v "$PWD/backups/restored":/data` in place of the volume, and the same settings as before.

## Verification

1. Check that the backup directory holds `server.sqlite`, `master.key`, `manifest.json` and a `users` directory. Use `sudo ls`, because only uid 10001 can read it.
2. After a restore, sign in and open the Inbox. Your mail and accounts are there.

## Recovery

A restore writes a new directory and leaves the volume `postroom-data` as it was. If the restored server is wrong, remove its container. Then start a container on `postroom-data` again.

A restore checks each file against the backup's manifest, and stops at the first file that does not match. Use an older backup in that case.
