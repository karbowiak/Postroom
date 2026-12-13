# Agent guide

Use this guide when you work on Postroom in this checkout. It lists the layout, the rules for each part and the checks to run.

## Layout

| Path | Contents |
| --- | --- |
| `backend/` | The Rust server: HTTP API, MCP endpoint, queue worker and scheduler. Axum, aide, SQLx on SQLite and River. |
| `backend/migrations/` | Numbered migrations: `server/` for `server.sqlite`, `user/` for each user's database. |
| `backend/tests/` | Acceptance tests that start the built server with disposable data. |
| `frontend/` | The Native Shell (nsh) app for the web, macOS, Windows, Linux and Android. `App.tsx` runs on fixtures; `ApiApp.tsx` runs on a server. |
| `frontend/api/` | The OpenAPI contract and its TypeScript types, written by `bun scripts/sync-api.ts`. Do not edit them by hand. |
| `frontend/fixtures/` | The synthetic backend that `App.tsx` and the tests use. |
| `docs/` | User and contributor documentation. [Documentation index](docs/index.md) |
| `.github/workflows/` | `ci.yml` checks each push to `main`. `release.yml` builds each `v*` tag. |

## Checkout

- Work in the current checkout. Create or switch to another Git worktree only if the user requests or approves it for this task. This also applies to tools and agents that create worktrees.
- Check the workspace state and keep concurrent changes.
- Run the checks for the part you changed. Run the full suites only for a large change. [Development](docs/development.md)

## Backend

- Resolve the Postroom user from the authenticated identity or durable job. Keep provider account IDs and user data scoped to that user.
- Route provider connections through the shared outbound policy. Store credentials with the existing secret storage. Keep secrets, tokens and provider payloads out of logs.
- Use bound SQL parameters. Add a numbered migration to change a schema that a release applied.
- Keep HTTP request and response types in Rust, and register each operation with the OpenAPI contract. Document its wire types, authentication and errors with the route.

## Frontend

- After an API change, build the server and run `bun scripts/sync-api.ts` in `frontend/`. Then update the fixtures that the type check names.
- Add a fixture route for each new API call, with synthetic data only.
- Give each control that a test presses a `testID`.
- Run `nsh check`, then the test files for the change: `nsh test tests/<file>`. CI runs the tests with `TZ=Europe/Copenhagen`.

## Releases

- Add each user-visible change under **Unreleased** in `CHANGELOG.md` in the same commit.
- Push to `main` only after the checks pass. A push runs `ci.yml`.
- Tag a release only when the user asks. [Publish a release](docs/releases.md)

## Secrets and data

- Never commit `.env`, `backend/data/`, `backend/data-seed/`, `master.key`, passwords or tokens.
- `.env` holds the local copy of the update key, `NSH_UPDATE_KEY`. Never print it or copy it into a file under Git.
- Test with disposable data directories, synthetic accounts and local fixtures. Keep real providers and real recipients out of tests.
- Keep real message content out of test output, logs and screenshots. Take screenshots of `App.tsx` on fixtures.

## Documentation

- Follow the house style. [Documentation style](docs/STYLE.md)
- Keep commands, settings and API names exact.
- When you add or remove a document, update [the documentation index](docs/index.md) and the README links.
