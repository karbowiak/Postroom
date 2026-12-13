# Back up and restore a server

This procedure copies a Postroom server's data to a backup directory, and restores a server from one. A backup holds the databases, but not the master key, `master.key`.

The master key opens your stored credentials, and encrypted databases. A restore needs it, so keep a copy of it apart from the backups, such as in a password manager. The backup's `manifest.json` names the key it needs, without revealing the key. [Encrypt the databases](encryption.md)

## Prerequisites

- A server that runs in a container named `postroom` on the volume `postroom-data`. [Run a Postroom server](installation.md)
- A `backups` directory on the host that the container's user, uid 10001, can write: `mkdir backups && sudo chown 10001 backups`. Keep it private.
- For a restore, the master key as a file in `backups`, such as `backups/master.key`. To make it from the text in a password manager: `echo '<saved text>' | base64 -d > backups/master.key`.

A backup or restore writes a new directory. Its name must not exist yet.

## Procedure

To back up:

1. Stop the server: `docker stop postroom`.
2. Copy the data into a new directory in `backups`:

   ```sh
   docker run --rm -v postroom-data:/data -v "$PWD/backups":/backups \
     ghcr.io/karbowiak/postroom database:backup /backups/2026-12-13
   ```

   A server with `POSTROOM_MASTER_KEY_FILE` needs the same setting and key file in this container, to open its encrypted databases.

3. Start the server: `docker start postroom`.

To restore:

1. Stop the server: `docker stop postroom`.
2. Restore the backup into a new data directory in `backups`:

   ```sh
   docker run --rm -v "$PWD/backups":/backups \
     ghcr.io/karbowiak/postroom --data-dir /backups/restored database:restore /backups/2026-12-13 \
     --master-key /backups/master.key
   ```

   The restore puts the key in the new data directory. With `POSTROOM_MASTER_KEY_FILE` set, it leaves the key there and checks that it matches.

3. Remove the old container: `docker rm postroom`.
4. Start a new container with `-v "$PWD/backups/restored":/data` in place of the volume, and the same settings as before.

## Verification

1. Check that the backup directory holds `server.sqlite`, `manifest.json` and a `users` directory, and no `master.key`. Use `sudo ls`, because only uid 10001 can read it.
2. After a restore, sign in and open the Inbox. Your mail and accounts are there.

## Recovery

A restore writes a new directory and leaves the volume `postroom-data` as it was. If the restored server is wrong, remove its container. Then start a container on `postroom-data` again.

A restore checks each file against the backup's manifest, and stops at the first file that does not match. Use an older backup in that case.

A restore without the master key stops with "The backup needs its master key", and names the key. A restore with another key stops with "This master key is not the backup's". Give it the key the manifest names.

Backups from Postroom 0.2.2 and earlier hold `master.key` themselves. A restore of one needs no `--master-key`.
