# Development

This reference lists the commands, checks and rules for work on the Postroom source. To start a development server, see [Run Postroom locally](install.md).

## Contract

### Commands

| Command                | Purpose                                                         |
| ---------------------- | --------------------------------------------------------------- |
| `bun run dev`          | Development server on `127.0.0.1:3010` with hot reload          |
| `bun run build`        | Production build in `.output/`                                  |
| `bun run start`        | Run the production build with `.env`                            |
| `bun run check`        | All checks: budgets, format, lint, types and tests              |
| `bun run fix`          | Apply the formatter and the lint fixes                          |
| `bun run format:check` | Prettier check                                                  |
| `bun run lint`         | ESLint, the complexity check and Stylelint                      |
| `bun run typecheck`    | Types of the app, the scripts and the tests                     |
| `bun run test`         | Vitest, on a disposable database                                |
| `bun run audit`        | Dependency audit for high and critical advisories               |
| `bun run db:status`    | Migration status. See [PostgreSQL](database.md#migrations).     |
| `bun run screenshots`  | Screenshots with synthetic data. See [Synthetic demo](demo.md). |

Do not run `bun run build` in a checkout while `bun run dev` runs there. Both write to `.nuxt/`. Use a second checkout or a Git worktree.

### Quality gates

| Gate   | Runs                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------ |
| Commit | Whitespace, Prettier, ESLint, Stylelint and the budgets, on the staged content only                    |
| Push   | Lint budgets and a gitleaks secret scan of the commits that the remote does not have yet               |
| GitHub | Checks for each push to `main` and pull request. Version tags also build and publish. See [CI](ci.md). |

- `bun install` installs the hooks from `.githooks/`. Run `bun run hooks:install` to repair them.
- The hooks check and do not change files. Run `bun run fix`, review the result, then stage it.
- `bun run check:staged` and `bun run check:push` run the hook checks by hand.

### Release a version

Prepare each release from `main`. Finish the tag’s run before you start the next release.

| Release | Preparation command                   | Version file                | Notes                                       |
| ------- | ------------------------------------- | --------------------------- | ------------------------------------------- |
| Server  | `bun scripts/release.ts server 0.1.6` | `package.json`              | [`CHANGELOG.md`](../CHANGELOG.md)           |
| App     | `bun scripts/release.ts app 0.1.6`    | `src-tauri/tauri.conf.json` | [`CHANGELOG-apps.md`](../CHANGELOG-apps.md) |

1. For an app release, set the [Android](android.md#sign-builds-in-github-actions) and [desktop updater](desktop.md#sign-updater-artifacts) signing secrets.
2. Record user-visible changes under **Unreleased** in the release’s changelog.
3. Run the preparation command with the next version. For a pre-release, use a suffix such as `-rc.1`.
4. Review the dated changelog entry and the version file.
5. Commit both files.
6. Push `main`.
7. Wait for the **CI** run on `main` to pass.
8. Run the tag command that the script prints while `HEAD` is on the release commit.
9. Run the tag push command that the script prints.

For the first split release, prepare both versions as `0.1.6` and commit all four files together. Push `app-v0.1.6` first. Wait for the app tag workflow to publish the installers and update `app-latest`. Then push `v0.1.6` on the same commit to publish the server and its compatibility assets.

After the tag run succeeds, check the GitHub Release. For a server release, check the **Publish multi-platform image** summary. For a stable app release, check the [app update feed](ci.md#app-updates-and-the-compatibility-release).

### Code rules

- TypeScript `any` is an error in the app, the scripts and the tests. There are no exceptions.
- Ordinary lint uses one ESLint pass for diagnostics and the complexity budget. Fix and prune commands measure complexity after applying changes.
- The cognitive complexity limit for one function is 20.
- `eslint-suppressions.json` lists the older findings that are still open. New findings fail.
- `quality-complexity.json` sets a complexity budget for each file that is over the limit.
- No budget can grow. A commit, a push and CI each compare with the earlier state.
- After you reduce older findings, run `bun run lint:prune`. It lowers the budgets.
- Duplicate branches and identical function bodies are errors.

### Tests

- `bun run test` needs a running PostgreSQL and `POSTROOM_DATABASE_PASSWORD`. Set `POSTROOM_TEST_ADMIN_URL` or `DATABASE_ADMIN_URL` for provisioning.
- The run creates a database with a random name, uses synthetic data, then drops that database.
- The tests stop if the database name does not start with `postroom_test_`.
- Shared fixtures live in [`tests/helpers/`](../tests/helpers). They provide synthetic accounts, DAV collections and objects, H3 requests and account-scoped query caches.
- Server tests are the default. An interface test starts with the directive `// @vitest-environment happy-dom`. Leading whitespace and a byte order mark are allowed. Mentions elsewhere do not select the interface test project.
- Tests run in one worker.
- Tests never contact a real mail, groupware or model server.

### Verification scripts

The live checks and screenshot script share [`scripts/lib/verification-context.ts`](../scripts/lib/verification-context.ts). It creates disposable users and sessions. It closes registered clients and removes users after success or failure.

The first-run check starts a separate server with an empty database. The mail shortcut check runs a browser fixture without a user or database.

`bun run dev` and `bun run build` bundle the MCP views into `server/assets/mcp-views/`. Run `bun scripts/build-mcp-views.ts` again after editing a view while the dev server is running.

`POSTROOM_TEST_URL` selects the server. The default is `http://localhost:3010`.

`verify-notifications.ts` saves screenshots in a new temporary directory and prints its path. Pass an output directory as its first argument to keep captures in a chosen location. It uses the shared Chromium locator: set `PLAYWRIGHT_CHROMIUM`, or install Chromium with `bunx playwright-core install chromium`.

| Script                                 | Checks                                                              |
| -------------------------------------- | ------------------------------------------------------------------- |
| `bun scripts/verify-live.ts`           | HTTP, server rendering, MCP and WebSocket                           |
| `bun scripts/verify-mcp.ts`            | MCP discovery, views, scopes, isolation, search and drafts          |
| `bun scripts/verify-mail-writes.ts`    | Draft writes, permissions and limits. It sends no mail.             |
| `bun scripts/verify-mail-render.ts`    | Remote content consent and sender grants                            |
| `bun scripts/verify-mail-shortcuts.ts` | Keyboard shortcuts in Chromium and WebKit                           |
| `bun scripts/verify-notifications.ts`  | Push subscriptions with a synthetic browser                         |
| `bun scripts/verify-sessions.ts`       | Session rotation and revocation                                     |
| `bun scripts/verify-connections.ts`    | Connection settings over HTTP. It writes to no remote server.       |
| `bun run verify:first-run`             | First user, passkey, invite and reset link, on a temporary database |

These diagnostic commands use the default user and report connection counts or view timings.

| Command           | Checks                                           |
| ----------------- | ------------------------------------------------ |
| `bun run inspect` | The IMAP and DAV connections of the default user |
| `bun run profile` | View timings from the local index                |

### Database tools

| Command                                                 | Purpose                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------- |
| `bun run db:profile`                                    | `EXPLAIN ANALYZE` in a read-only transaction on your data     |
| `bun run db:benchmark -- --rows 2000000 --accounts 100` | A benchmark on a synthetic database that it creates and drops |

### Compilers

- TypeScript 7 supplies the native `tsc` through the alias `@typescript/native`.
- Vue and ESLint use the TypeScript 6 compatibility package through the alias `typescript`.
- Vitest runs with in-memory transforms. Its file cache fails with the Bun database setup.

## Defaults

| Item                | Default                                             |
| ------------------- | --------------------------------------------------- |
| Bun version         | 1.4.4, from `package.json`                          |
| Format              | Prettier: no semicolons, single quotes, 110 columns |
| Test environment    | Server project, one worker                          |
| Development address | <http://localhost:3010>                             |

## Failure modes

| Error or symptom                                                   | Cause and action                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `Run bun install (or bun run prepare) before committing.`          | `.nuxt/` is missing. Run `bun install`.                                  |
| `formatting differs from Prettier`                                 | Run `bun run fix`, then stage the files again.                           |
| `The Git index changed during checks. Retry the commit.`           | A tool changed the index during the hook. Commit again.                  |
| `Tests require POSTROOM_TEST_ADMIN_URL or DATABASE_ADMIN_URL`      | `.env` has no administrator URL. See [Run Postroom locally](install.md). |
| A budget error after a refactor                                    | A file has more over-limit complexity than before. Split the function.   |
| `vue-tsc` reports `TS2339` on a template with `//` in an attribute | Write `&#47;&#47;` in the attribute.                                     |
| The development server breaks after a build                        | A build ran in the same checkout. Restart `bun run dev`.                 |

## Source

- Scripts: [`package.json`](../package.json) and [`scripts/`](../scripts)
- Hooks: [`.githooks/`](../.githooks), [`scripts/check-staged.ts`](../scripts/check-staged.ts) and [`scripts/check-push.ts`](../scripts/check-push.ts)
- Lint rules: [`eslint.config.mjs`](../eslint.config.mjs)
- Budgets: [`eslint-suppressions.json`](../eslint-suppressions.json) and [`quality-complexity.json`](../quality-complexity.json)
- Test setup: [`vitest.config.ts`](../vitest.config.ts), [`tests/postgres-setup.ts`](../tests/postgres-setup.ts) and [`tests/postgres-fixture.ts`](../tests/postgres-fixture.ts)
