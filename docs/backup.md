# Back up and restore a server

This procedure backs up a Postroom server and restores a server from a backup. A running server backs itself up on a schedule: to a directory, to S3-compatible storage, or to both. You can also copy a stopped server to a backup directory.

A backup holds the databases, but not the master key, `master.key`. The master key opens your stored credentials, and encrypted databases. A restore needs it, so keep a copy of it apart from the backups, such as in a password manager. The backup's `manifest.json` names the key it needs, without revealing the key. [Encrypt the databases](encryption.md)

## Prerequisites

- A server that runs in a container named `postroom` on the volume `postroom-data`. [Run a Postroom server](installation.md)
- A `backups` directory on the host that the container's user, uid 10001, can write: `mkdir backups && sudo chown 10001 backups`. Keep it private.
- For encrypted archives, the [age](https://age-encryption.org) tools on a computer you trust, apart from the server.
- For S3, a bucket, and an access key that can write, list and delete objects under the backup prefix.
- For a restore, the master key as a file in `backups`, such as `backups/master.key`. To make it from the text in a password manager: `echo '<saved text>' | base64 -d > backups/master.key`.

A backup or restore writes a new directory or file. Its name must not exist yet.

## Procedure

### Make an age key pair

An archive encrypted with age opens only with the identity file that matches its public key. Make the pair on a computer you trust, not on the server.

1. Make the key pair: `age-keygen -o postroom-backup.key`.
2. Copy the public key that the command prints: `Public key: age1…`.
3. Keep `postroom-backup.key` apart from the server and the backups, such as in a password manager.

Whoever has `postroom-backup.key` can read the archives. Without it, nobody can, you included. Post-quantum keys, `age-keygen -pq`, work too. One server uses one kind.

### Turn on scheduled backups

1. Stop the server: `docker stop postroom`.
2. Remove the container: `docker rm postroom`.
3. Start a new container with the same settings, and the backup settings:

   ```sh
   -v "$PWD/backups":/backups \
   -e POSTROOM_BACKUP_DIR=/backups \
   -e POSTROOM_BACKUP_AGE_RECIPIENT=age1… \
   ```

   To back up to S3 in place of, or beside, the directory, add:

   ```sh
   -e POSTROOM_BACKUP_S3_URL=s3://my-bucket/postroom \
   -e POSTROOM_BACKUP_S3_REGION=eu-central-1 \
   -e AWS_ACCESS_KEY_ID=… -e AWS_SECRET_ACCESS_KEY=… \
   ```

   For MinIO, Cloudflare R2 and other S3-compatible services, also set `POSTROOM_BACKUP_S3_ENDPOINT`, such as `https://<account>.r2.cloudflarestorage.com`.

4. Follow the log: `docker logs -f postroom`. A `backup` line names the destinations.

The server backs up when it starts without an earlier backup, then every 24 hours. Each destination keeps the 7 newest archives. `POSTROOM_BACKUP_INTERVAL_HOURS` and `POSTROOM_BACKUP_KEEP` change this. [Server configuration](configuration.md)

To back up at once, press **Back up now** in Settings → System, or run `docker exec postroom postroom-server database:backup --to-configured`.

A backup goes to each destination as one archive, `postroom-<UTC time>.tar`, or `.tar.age` when it is encrypted. The archive is a tar of `manifest.json`, `server.sqlite` and `users/<id>/postroom.sqlite`. Without `POSTROOM_BACKUP_AGE_RECIPIENT`, whoever gets an archive can read it, and the log warns of this at each start. Encrypted databases stay encrypted inside an archive either way.

The server goes on serving while it backs up. It copies each database in one read transaction, so each copy is consistent. It copies the databases one after another, so together they are near-simultaneous: a mailbox can hold changes from a moment after the server database's copy. A restored server works with such a backup.

### Back up a stopped server

1. Stop the server: `docker stop postroom`.
2. Copy the data into a new directory in `backups`:

   ```sh
   docker run --rm -v postroom-data:/data -v "$PWD/backups":/backups \
     ghcr.io/karbowiak/postroom database:backup /backups/2026-12-13
   ```

   A server with `POSTROOM_MASTER_KEY_FILE` needs the same setting and key file in this container, to open its encrypted databases.

3. Start the server: `docker start postroom`.

### Restore

A restore takes a backup directory, or an archive file. To restore from S3, download the archive first.

1. Stop the server: `docker stop postroom`.
2. For an archive in S3, download it into `backups`: `aws s3 cp s3://my-bucket/postroom/postroom-20261213T020000Z.tar.age backups/`.
3. For an encrypted archive, put the age identity file in `backups`, such as `backups/postroom-backup.key`.
4. Restore the backup into a new data directory in `backups`:

   ```sh
   docker run --rm -v "$PWD/backups":/backups \
     ghcr.io/karbowiak/postroom --data-dir /backups/restored database:restore \
     /backups/postroom-20261213T020000Z.tar.age \
     --identity /backups/postroom-backup.key --master-key /backups/master.key
   ```

   For a backup directory or a `.tar` archive, leave out `--identity`. A backup whose manifest names no key needs no `--master-key`.

   The restore puts the key in the new data directory. With `POSTROOM_MASTER_KEY_FILE` set, it leaves the key there and checks that it matches.

5. Remove the old container: `docker rm postroom`.
6. Start a new container with `-v "$PWD/backups/restored":/data` in place of the volume, and the same settings as before.

A restore unpacks an archive into private staging first. It accepts only the files a backup holds, as regular files. It checks each file against the manifest, and each database's integrity, before it writes the new data directory.

## Verification

1. In Settings → System, find **Backups**. It shows the last backup with its size, and when the next one runs.
2. List the backup directory: `sudo ls backups`. It holds `postroom-<time>.tar.age` files, and no `master.key`.
3. Copy an archive to the computer that holds `postroom-backup.key`.
4. List the archive: `age -d -i postroom-backup.key postroom-<time>.tar.age | tar -t`. It shows `manifest.json`, `server.sqlite` and the `users` databases.
5. For a backup directory, check that it holds `server.sqlite`, `manifest.json` and a `users` directory, and no `master.key`.
6. After a restore, sign in and open the Inbox. Your mail and accounts are there.

## Recovery

A restore writes a new directory and leaves the volume `postroom-data` as it was. If the restored server is wrong, remove its container. Then start a container on `postroom-data` again.

A failed backup keeps each destination's older archives: a destination drops its oldest archives only after it has a new one. Settings → System shows the failure by its category, such as `Could not upload the archive to S3: S3 returned HTTP 403`. Fix the cause. The server tries again an hour later, or press **Back up now**.

A failed S3 upload aborts its parts. A server that stops during an upload can leave parts behind: set a lifecycle rule on the bucket that removes incomplete multipart uploads after a day.

If Settings → System shows "The scheduled backup is late", the scheduler or the queue worker does not run. Run `serve --all`, or `cron:run` and `queue:work`, with the same backup settings.

A restore checks each file against the backup's manifest, and stops at the first file that does not match. "The archive is damaged or incomplete" means a truncated or changed archive. Download it again, or use an older backup.

A restore of an encrypted archive without its identity stops with "The archive is encrypted. Give its age identity file with --identity." Another identity stops it with "This age identity does not open the archive."

A restore without the master key stops with "The backup needs its master key", and names the key. A restore with another key stops with "This master key is not the backup's". Give it the key the manifest names.

Backups from Postroom 0.2.2 and earlier hold `master.key` themselves. A restore of one needs no `--master-key`.
