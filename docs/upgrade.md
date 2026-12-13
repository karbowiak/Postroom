# Upgrade a server

This procedure moves a Postroom server to a new release. The server applies its database migrations when it starts, and the web app updates with it.

## Prerequisites

- A backup made before the upgrade. [Back up and restore a server](backup.md)
- The notes of each release since yours, in the [changelog](../CHANGELOG.md).

## Procedure

1. Pull the new image: `docker pull ghcr.io/karbowiak/postroom:latest`.
2. Stop the old container: `docker stop postroom`.
3. Remove the old container: `docker rm postroom`.
4. Start a new container with the same volume and settings as before.

To stay on one minor version, use its tag, such as `ghcr.io/karbowiak/postroom:0.2`. Release candidates have only their own tag, such as `0.2.1-rc.1`.

## Verification

1. Read `docker logs postroom`. Lines that start with `upgrade` show data migrations: what each does, how far it is and about how long is left. The server answers when they finish.
2. Open `POSTROOM_PUBLIC_URL/health`. It answers `ok`.
3. As an administrator, open Settings → System. It shows the new version.
4. Reload each open tab, so it loads the new web app.

## Recovery

An older release may not open a data directory that a newer release migrated. To go back:

1. Remove the new container.
2. Restore the backup from before the upgrade. [Back up and restore a server](backup.md)
3. Start the older release's tag on the restored data directory.
