# Encrypt the databases

This procedure encrypts a Postroom server's databases at rest, and turns the encryption off again. SQLCipher encrypts each database whole: its pages, its journal and its write-ahead log.

Each database has a key of its own, derived from the master key, `master.key`. The master key opens every database and every stored credential. Without it, nobody can read the data, you included.

Encryption protects copies of the data: a lost disk, a backup, or a volume that someone else can read. The running server needs the key, so a person who controls the server can still read the data. To keep the key off the data volume, store it elsewhere and set `POSTROOM_MASTER_KEY_FILE`.

## Prerequisites

- A backup from before the change. [Back up and restore a server](backup.md)
- A password manager or another safe place for the master key, away from the server.
- Free disk space as large as the largest database, for its encrypted copy.
- Time for one pass over the data, while the server does not answer. A 5.6 GB mailbox took 70 seconds on a laptop's SSD.

Searching encrypted mail costs more, since every page read is decrypted. On that mailbox, a search by meaning took 240 ms in place of 190 ms.

## Procedure

To encrypt the databases:

1. Stop the server: `docker stop postroom`.
2. Remove the container: `docker rm postroom`.
3. Start a new container with the same settings and `-e POSTROOM_ENCRYPT_DATABASES=true`.
4. Follow the log: `docker logs -f postroom`. The server answers when every database is encrypted.
5. Print the master key as text: `docker exec postroom base64 /data/master.key`.
6. Save that text in your password manager.

Keep `POSTROOM_ENCRYPT_DATABASES=true` in the container's settings. Without the setting, the server keeps each database as it is; `false` decrypts them.

To keep the master key outside the data directory:

1. Stop the server, and remove its container.
2. Move `master.key` from the volume to a file the container can read, such as a Docker or Kubernetes secret.
3. Start a new container with `POSTROOM_MASTER_KEY_FILE` set to that file's path in the container.

To turn the encryption off:

1. Start the server with `POSTROOM_ENCRYPT_DATABASES=false` in place of `true`.
2. Wait for the log to show each database decrypted.
3. Remove the setting at the next restart.

## Verification

1. In the log, find a line for each database, such as `upgrade  Encrypting the mailbox of user 1 · done in 1 min 9 s`.
2. Run `docker exec postroom head -c 15 /data/server.sqlite`. An encrypted database prints random bytes, not `SQLite format 3`.
3. Sign in, open the Inbox and search your mail.

## Recovery

A conversion that stops halfway, such as at a restart, continues at the next start. The databases it finished stay converted, and it starts the unfinished one again from its original.

If the server stops with "The master key does not open this database", it found another master key than the one that encrypted the data. Put the saved key back in place: `echo '<saved text>' | base64 -d > master.key`. Without that key, restore a backup from before the encryption.

If the server stops with "Another Postroom process has the data directory open", stop the other server, worker or command, and start the server again.
