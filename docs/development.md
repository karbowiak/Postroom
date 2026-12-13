# Development

This reference lists the commands and checks for working on Postroom: the Rust server in `backend/` and the Native Shell (nsh) apps in `frontend/`.

## Contract

### Server

Run Make targets from the project root. Add `ARGS='…'` to pass options to the binary.

| Command | Purpose |
| --- | --- |
| `make serve` | Run HTTP, the queue worker and the scheduler in one process. |
| `make dev` | Run the same, restarting on changes to Rust files, migrations and Cargo files. Needs Watchexec. |
| `make cli` | List the commands. Pass a command, or its `--help`. |
| `make cli ARGS='queue:status'` | Count jobs by state. |
| `make cli ARGS='mail:sync --user operator@example.test --wait'` | Queue an IMAP sync and wait for a running worker to finish it. |
| `make cli ARGS='cron:run --once'` | Run one scheduler pass. |
| `make cli ARGS='database:migrate'` | Apply the server migrations and migrate the user databases. |

The server documents its API with Scalar at `/docs` and as OpenAPI at `/openapi.json`. Register each operation with aide's `api_route`. Describe request bodies, responses and query parameters with Serde and schemars `JsonSchema`. Document each operation's authentication, status codes and errors.

### Apps

Run these commands from `frontend/`.

| Command | Purpose |
| --- | --- |
| `nsh run --target macos` | Run `App.tsx`, the app over fixture data. |
| `nsh run ApiApp.tsx --target macos` | Run the app over a server. Sign in to `127.0.0.1:3210` for `make serve`. |
| `bun scripts/sync-api.ts` | Write `api/` again from a built server, after an API change. |
| `swift scripts/render-icon.swift` | Render the app icons in `assets/icon/` from their SVG sources. Needs macOS. |
| `sh ext/postroom-native/android/build.sh` | Compile the app's Android Java, the push receiver and the secure store, into `push.jar`, before an Android build. Needs a JDK and `ANDROID_HOME` with platform 35. |

The fixture backend in `fixtures/` answers the app's API requests with synthetic data. It types its routes against `api/schema.ts`. [Frontend notes](../frontend/NOTES.md)

### Checks

| Area | Commands |
| --- | --- |
| Server, in `backend/` | `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`, `cargo audit`, `cargo test --locked` |
| Apps, in `frontend/` | `nsh check`, `nsh test` |

`cargo audit` checks `Cargo.lock` against the RustSec advisories. `backend/.cargo/audit.toml` lists the advisories accepted after review, each with its reason. Review the list when a dependency changes.

CI, the release and the image install NSH with `frontend/scripts/install-nsh.sh` (`install-nsh.ps1` on Windows). The script installs `NSH_VERSION` only after its archive matches the SHA-256 in `frontend/scripts/nsh.sha256`. To move to a new NSH release, add its lines to `nsh.sha256`, then change `NSH_VERSION` in both workflows and the `Dockerfile`.

The server builds SQLite as SQLCipher, with OpenSSL and sqlite-vec compiled in, so a build needs a C compiler, Make and Perl. The first build takes a few minutes longer.

A release that must change stored data, not only the schema, adds a step to `backend/src/upgrade.rs`. Steps run once per mailbox before the server serves, report their progress, and must be safe to run again after an interruption.

The server's acceptance suite starts the built server with disposable data directories, synthetic accounts and loopback fixtures. It needs no Docker, external providers or credentials. A Cargo filter runs part of it, such as `cargo test --locked --test backend_acceptance cli::`. [Acceptance coverage](../backend/tests/RUST-COVERAGE.md)

The native module's secure store tests use this computer's Keychain, Credential Manager or Secret Service, under test service names that they remove. Run them with `cargo test -- --ignored` in `frontend/ext/postroom-native`.

`nsh test` runs the app's tests headless over fixture data. Add `--target macos` to run a test in a real window, for example to take a screenshot. The screenshots in `docs/images/` come from the fixture app this way, at 1600 × 1000.

A push to `main` runs these checks in `.github/workflows/ci.yml`. A warm run takes about three minutes. Pull requests run no workflows.

## Defaults

| Setting | Default |
| --- | --- |
| Data directory of `make serve` | `backend/data/`. Use a disposable directory, such as `POSTROOM_DATA_DIR=$(mktemp -d)`, for tests by hand. |
| Server address | `http://127.0.0.1:3210` |
| Fixture time zone | `Europe/Copenhagen`. CI runs the app tests with `TZ=Europe/Copenhagen`. |

Every server setting is in [Configuration](configuration.md).

## Failure modes

| Symptom | Action |
| --- | --- |
| App tests fail with "Invalid time zone specified: Europe/Copenhagen" | Run them with `TZ=Europe/Copenhagen`: nsh knows only the device's time zone. |
| `nsh run` on macOS shows no notifications | Package the app: `nsh package --target macos ApiApp.tsx`. Only a packaged app shows them. |
| A CI run takes about 15 minutes | Wait for it. The first run after a new Rust, nsh or dependency version builds the cache again. |
| The web package fails with "can't find crate for `core`" | Install the WebAssembly target: `rustup target add wasm32-unknown-unknown`. |

## Source

- Commands: [Makefile](../Makefile), [CLI](../backend/src/cli.rs), [server entry point](../backend/src/main.rs)
- API and checks: [HTTP router](../backend/src/api.rs), [server tests](../backend/tests/), [app tests](../frontend/tests/)
- CI: [ci.yml](../.github/workflows/ci.yml)
