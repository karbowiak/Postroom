# Run Postroom locally

This procedure starts Postroom from a source checkout. The result is a development server at <http://localhost:3010> with PostgreSQL in Docker.

To run a container image instead, see [Deploy with Docker Compose](deploy.md).

## Prerequisites

- [Bun](https://bun.sh) 1.4.4 or later. `package.json` pins the version.
- Docker with Docker Compose.
- A checkout of this repository.
- Free loopback ports `3010` (app) and `55432` (PostgreSQL).

## Procedure

1. Install the dependencies. This step also installs the Git hooks.

   ```sh
   bun install --frozen-lockfile
   ```

2. Copy the example environment file. Do not overwrite an existing `.env`.

   ```sh
   cp .env.example .env
   ```

3. Generate two random passwords.

   ```sh
   openssl rand -hex 24
   openssl rand -hex 24
   ```

4. In `.env`, set `POSTROOM_POSTGRES_PASSWORD` to the first password.
5. In `.env`, replace `ADMIN_PASSWORD` in `DATABASE_ADMIN_URL` with the first password.
6. In `.env`, set `POSTROOM_DATABASE_PASSWORD` to the second password.
7. In `.env`, replace `APP_PASSWORD` in `DATABASE_URL` with the second password.
8. Start PostgreSQL.

   ```sh
   docker compose up -d --wait postgres
   ```

9. Apply the database migrations.

   ```sh
   bun run db:migrate
   ```

10. Start the development server. Keep this terminal open.

    ```sh
    bun run dev
    ```

11. Open <http://localhost:3010>.
12. Create the first user. Postroom makes this user the administrator.
13. Connect a mail account. See [Connect your accounts](accounts.md).

## Verification

- `bun run db:status` prints `"pending": []`.
- A new database shows the page **Welcome to Postroom.** at <http://localhost:3010>.
- After you connect a mail account, the footer shows the number of indexed messages.

## Recovery

- **Port `55432` is in use.** Set `POSTROOM_POSTGRES_PORT` in `.env`. Use the same port in `DATABASE_URL` and `DATABASE_ADMIN_URL`.
- **The server reports `Failed to connect`.** PostgreSQL is not running. Run `docker compose up -d --wait postgres`.
- **The PostgreSQL volume existed before Postroom.** Run `bun run db:provision` one time. It creates the roles and extensions.
- **Startup fails on `PUBLIC_URL`.** Use `http://localhost:3010` for local work. Other hosts need an HTTPS origin.

To stop the database, run `docker compose stop postgres`. The data stays in `.data/postgres/`.

## Next steps

- [Connect your accounts](accounts.md)
- [Connect an MCP client](mcp-connect.md)
- [Search and AI](search-and-ai.md), for semantic search and automatic tags
- [Development](development.md), for checks and tests
