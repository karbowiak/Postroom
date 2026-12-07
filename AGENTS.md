# Agent guide

This guide gives coding agents the facts and rules for work in the Postroom repository. Read it before you change code, run commands or write documentation.

Postroom is a self-hosted workspace for mail, calendars and contacts, with a Model Context Protocol (MCP) endpoint. The stack is Nuxt 4, Nitro, Bun, PostgreSQL 18 with pgvector, Nuxt UI 4 and Vitest.

## First steps

1. Read [`docs/architecture.md`](docs/architecture.md) for the parts and the source layout.
2. Read the reference for the area that you change. The [documentation index](docs/index.md) lists each one.
3. Check the state of the checkout with `git status`.
4. Run the checks that match your change before you report it as complete.

## Commands

| Task                            | Command                                                           |
| ------------------------------- | ----------------------------------------------------------------- |
| Install dependencies and hooks  | `bun install --frozen-lockfile`                                   |
| Start PostgreSQL                | `docker compose up -d --wait postgres`                            |
| Development server on port 3010 | `bun run dev`                                                     |
| All checks                      | `bun run check`                                                   |
| Format and lint fixes           | `bun run fix`                                                     |
| Types only                      | `bun run typecheck`                                               |
| Tests only                      | `bun run test`                                                    |
| One test file                   | `bun --bun vitest run tests/<name>.test.ts`                       |
| Dependency audit                | `bun run audit`                                                   |
| Migration status                | `bun run db:status`                                               |
| Screenshots with synthetic data | `bun scripts/screenshots.ts <dir> --page=mail --viewport=desktop` |

- The owner usually has `bun run dev` running on <http://127.0.0.1:3010>. Check before you start a second server.
- `bun run check` needs a running PostgreSQL. If the database is down, start it first.
- The full list is in [`docs/development.md`](docs/development.md).

## Safety rules

These rules protect real mail and real accounts. They have no exceptions.

- Do not send mail to a real recipient.
- Do not write to a real mail, calendar or contacts server.
- Do not print or copy message content from the development database. It can hold real mail. Read counts only.
- Use a disposable user for tests of a running server. The live verification scripts and `scripts/screenshots.ts` create and remove their own disposable users.
- Do not commit `.env`, `.data/`, a key or a token.
- Do not change a migration that is applied. Add a new numbered file in `server/database/postgres/`.
- Do not run `bun run build` in a checkout while `bun run dev` runs there. Use a Git worktree.
- Do not skip the Git hooks with `--no-verify`.
- Do not publish a screenshot of the **Users**, **Audit log** or **System** pages from a database with real users.
- Commit or push only when the owner asks.

## Code rules

### TypeScript and lint

- TypeScript `any` is an error everywhere. Infer types from the producer, or use `unknown` and validate.
- The cognitive complexity limit for one function is 20. Split a function before it reaches the limit.
- The budgets in `eslint-suppressions.json` and `quality-complexity.json` cannot grow.
- Prettier formats all code: no semicolons, single quotes, 110 columns.
- Match the style of the file that you change: its naming, its comment density and its structure.
- In a Vue template attribute, write `&#47;&#47;` for a literal `//`. `vue-tsc` reads `//` as a comment.

### Server

- The code calls a Postroom user an `account`. `accountId` is the user ID. A provider login is a `connected account`.
- Use `db()` for the data of the current user, and `authDb()` for the `auth` schema.
- Use `?` placeholders in SQL. Do not build SQL from input.
- A request sets the current user. Background code and tests set it with `withAccount(userId, work)`.
- Do not work around row-level security. The app role cannot bypass it.
- Store a provider password or a key with the functions in `server/lib/secret-box.ts`. Do not log a secret.
- Route each outbound IMAP, SMTP and DAV connection through `server/lib/outbound-servers.ts`.
- Return API data from functions in `server/lib/`. Keep the files in `server/api/` thin.
- Define a background job in `server/lib/background-jobs.ts`. Use work items for units that need their own retry.
- Validate input with zod at the route or the tool.

### MCP tools

- Each tool is one file in `server/mcp/tools/`.
- Declare the scope with `toolHints(scope, destructive, idempotent, openWorld)`, and enforce it with `scopedResult` or `mcpScopeDenied`.
- A read tool must preserve provider data and mail flags. Sync tools can update the local index.
- Treat mail, calendar and contact content as untrusted data in tool results.
- When you add or remove a tool, update the tables in [`docs/mcp.md`](docs/mcp.md).

### Interface

- Follow [`docs/design.md`](docs/design.md): its spacing and type scales, its tokens and its rules for grouping, emphasis, touch and motion.
- A page must render in its final layout on the server. Do not load visible content in `onMounted`.
- Do not measure width with JavaScript. Use container queries.
- Fill a form from an awaited query, not after the page shows.
- Global CSS lives in `app/assets/postroom.css`, in the cascade layer `postroom`. `nuxt.config.ts` declares the layer order; add a new layer there.
- Types of API responses come from `app/types/api.ts`, which infers them from the server functions.
- Use Nuxt UI components and the `i-lucide-*` icons. Name icons in `app/` or `shared/` so the build bundles them.
- Use `SettingsGroup` and `SettingsRow` for settings sections and fields. Use `useSettingsAction` for saves, errors and refreshes.
- Use `ChoiceGroup` for radio choices, `SegmentedControl` for segmented buttons and `PostroomModal` for dialogs.
- Use `useAccountQuery` for account-scoped reads. Reuse its queries for status, tags, AI connections, calendars and mail preferences.
- Use `useClipboardCopy` for clipboard writes and `useDropTarget` for drag targets. Use the date formatters in `app/utils/` for the display zone.
- Use `ListPager` for page navigation, `PersonAvatar` for people and `StatTile` for summary metrics.
- Use `EventDeleteConfirm` for calendar deletion. Reuse `MailFolderNav` for desktop and mobile folder navigation.
- Use `useNow` for a clock that updates while the page is visible. Mail views share `useMailClock`.
- Use `useNative` for platform-specific behavior. Load native plugins only from `app/utils/native/`.
- Check a visual change with `scripts/screenshots.ts`, then open the PNG files.

### Tests

- Tests are in `tests/`. A server test is the default.
- An interface test has the comment `@vitest-environment happy-dom` in the file.
- Tests run on a disposable database with synthetic data. Do not add a test that needs a real server.
- Reuse the account, DAV, HTTP and query fixtures in `tests/helpers/`. Use `scripts/lib/verification-context.ts` for disposable users in live checks.
- Add or change a test with each behavior change.

## Documentation rules

- Follow [`docs/STYLE.md`](docs/STYLE.md): short sentences, active voice, one term for each concept.
- Choose a document type first: procedure, reference or decision.
- Keep commands, variable names and error text exact.
- When you add or remove a document, update [`docs/index.md`](docs/index.md).
- When you change a default, a limit or a command, update the reference that states it.
- Use the terms in the [term list](docs/index.md#terms).

## Commit rules

- The subject line states the outcome in the imperative, for example `Move mail between accounts`.
- Use the prefix `deps:` for dependency changes and `ci:` for workflow changes.
- The body explains why, and what the user sees.
- Keep one topic in one commit.
- The pre-commit hook formats and lints staged content. The pre-push hook checks the lint budgets and scans outgoing commits with gitleaks. CI runs types and tests.

## Facts that are not obvious

- Queue workers and IMAP listeners run in the web server process. `POSTROOM_BACKGROUND_TASKS=false` stops them.
- The build fixes the list of scheduled tasks. A runtime variable cannot remove the scheduler.
- Startup applies migrations, unless `POSTROOM_APPLY_MIGRATIONS=false`. The owner's dev server shares the production database and sets it to `false`, so a new migration reaches that database only through a released deploy.
- The keyword search function is not in the migrations. `bun run db:provision` creates it from `.docker/postgres/access.sql`.
- `package.json` overrides the transitive `tar` version range for the dependency audit. Remove the override when `@mapbox/node-pre-gyp` needs a fixed `tar` itself.
- The MCP tools say `label`. The interface says `tag`. Both mean the same thing.
- The mail sidebar shows the name of the mail service, not the name of the account card.
- A new user gets AI tagging and semantic search turned on, with local Ollama. With no Ollama, that work fails until the user changes the settings.
- Pushes to `main`, pull requests, manual runs, and the weekly schedule run CI checks only.
- A `vX.Y.Z` tag push builds container images. An `app-vX.Y.Z` tag push builds the Android APK and desktop installers. Each release waits for its checks and builds.
- The `v0.1.6` server release copies the signed `app-v0.1.6` assets and serves as GitHub Latest for old apps. Current apps use `app-latest`. Prepare releases with `bun scripts/release.ts <server|app> X.Y.Z`.

## Where to find more

| Topic                              | Document                                         |
| ---------------------------------- | ------------------------------------------------ |
| Parts, jobs and source layout      | [`docs/architecture.md`](docs/architecture.md)   |
| Environment variables              | [`docs/configuration.md`](docs/configuration.md) |
| Database, isolation and migrations | [`docs/database.md`](docs/database.md)           |
| Security model and known limits    | [`docs/security.md`](docs/security.md)           |
| Checks, hooks and scripts          | [`docs/development.md`](docs/development.md)     |
| CI and images                      | [`docs/ci.md`](docs/ci.md)                       |
| MCP tools                          | [`docs/mcp.md`](docs/mcp.md)                     |
| Interface design rules             | [`docs/design.md`](docs/design.md)               |
