# Deploy with Docker Compose

This procedure runs the Postroom production image and PostgreSQL with Docker Compose. The result is Postroom at <http://localhost:3011>, ready for a reverse proxy.

## Prerequisites

- Docker with Docker Compose.
- A checkout of this repository. Compose reads `docker-compose.yml` and `.docker/` from it.
- For access from other computers: a reverse proxy that serves HTTPS.

## Procedure

1. Copy the example environment file. Do not overwrite an existing `.env`.

   ```sh
   cp .env.example .env
   ```

2. Generate two random passwords.

   ```sh
   openssl rand -hex 24
   openssl rand -hex 24
   ```

3. In `.env`, set `POSTROOM_POSTGRES_PASSWORD` to the first password.
4. In `.env`, set `POSTROOM_DATABASE_PASSWORD` to the second password.
5. If you use a reverse proxy, set `POSTROOM_PUBLIC_URL` to the exact HTTPS origin.
6. If you use a reverse proxy, set `TRUST_PROXY=true`.
7. Choose the image. Use one of these two options.

   Build the image from the checkout:

   ```sh
   docker compose up -d --build
   ```

   Or use the published image. Set `POSTROOM_IMAGE=ghcr.io/karbowiak/postroom:latest` in `.env`, then run:

   ```sh
   docker compose pull postroom
   docker compose up -d --no-build
   ```

8. Open <http://localhost:3011>, or the HTTPS origin of your proxy.
9. Create the first user. Postroom makes this user the administrator.
10. Back up the encryption key. See [Back up and restore](backup.md).

The published image is private at this time. Before you pull it, run `docker login ghcr.io` with a token that has package read access.

## Verification

- `docker compose ps` shows `postroom` and `postgres` as `healthy`.
- `curl -s http://localhost:3011/api/auth/session` returns JSON.
- The sign-in page loads in a browser.

## Recovery

- **The container exits with a `PUBLIC_URL` error.** Use an HTTPS origin without a path. Only loopback hosts can use HTTP.
- **Sign-in returns `Request origin is not allowed`.** The browser address does not match `POSTROOM_PUBLIC_URL`. Make them the same origin.
- **Sign-in returns `Too many attempts` for all users.** The proxy address is shared. Set `TRUST_PROXY=true`.
- **The app cannot write `.data/` on Linux.** Make the directory writable by user ID 1000.
- **You must go back to an earlier image.** Set `POSTROOM_IMAGE` to the earlier version tag or registry digest. Restore the matching [backup](backup.md) if a migration ran.

`docker compose down` stops both containers. The data stays in `.data/`.

## What Compose runs

| Service    | Image                           | Host address      | Data                |
| ---------- | ------------------------------- | ----------------- | ------------------- |
| `postroom` | `POSTROOM_IMAGE`                | `127.0.0.1:3011`  | `./.data/`          |
| `postgres` | `pgvector/pgvector:pg18-trixie` | `127.0.0.1:55432` | `./.data/postgres/` |

- Both services listen on loopback only. Expose Postroom through your reverse proxy.
- The app connects as the restricted role `postroom_app`. It never receives the administrator password.
- The app applies pending database migrations each time it starts.
- The app runs as the unprivileged user `bun`.
- `./.data/credentials.key` holds the encryption key, unless you set `POSTROOM_MASTER_KEY`.
- The app container cannot read `./.data/postgres/`.

Compose passes a fixed list of variables to the app. See [Configuration](configuration.md#docker-compose-variables).

## Update

1. [Back up](backup.md) the database and the encryption key.
2. Pull the new image with `docker compose pull`.
3. Start it with `docker compose up -d --no-build`.
4. Open **Settings → System** and check the migration status.

For image tags and release rules, see [CI and container releases](ci.md#images).
