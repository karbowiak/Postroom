# CI and container releases

The [CI workflow](https://github.com/karbowiak/Postroom/actions/workflows/quality.yml) runs on pull requests, pushes to `main`, version tags, manual dispatches and a weekly schedule.

- Code quality runs formatting, ESLint/SonarJS, Stylelint, type checks, tests and the existing debt budgets against a disposable PostgreSQL database.
- Repository checks validate Actions workflows and embedded shell, then scan Git history for secrets. Two exact historical keyboard shortcut findings are documented in `.gitleaksignore`; no source directory is excluded.
- The dependency audit rejects high or critical advisories.
- Native AMD64 and ARM64 runners build the production image and test its database startup, login page and unauthenticated mail/MCP boundaries. PR jobs have read-only repository permissions and never log into GHCR.
- After every check succeeds, trusted `main`/version-tag runs publish both platforms and assemble one multi-platform image. Build provenance and SBOM attestations are attached to each platform. A failed platform cannot advance release tags.

## Images

Images are published to [the repository's container package](https://github.com/karbowiak/Postroom/pkgs/container/postroom):

- `ghcr.io/karbowiak/postroom:latest` and `:main` follow successful `main` builds.
- `:sha-<full-commit-sha>` identifies the source revision. Pin a registry digest when a deployment must remain immutable across rebuilds.
- A `v1.2.3` Git tag publishes `:1.2.3`, `:1.2` and `:1`; `v0.x` tags do not publish a shared `:0` alias. Prereleases do not replace `latest`.

Set `POSTROOM_IMAGE=ghcr.io/karbowiak/postroom:latest` in `.env`, then run:

```sh
docker compose pull postroom
docker compose up -d --no-build
```

While the package is private, authenticate with `docker login ghcr.io` using a token with package read access. Publishing uses the workflow's built-in `GITHUB_TOKEN`, with package-write permission confined to the publishing jobs. Application credentials are not CI secrets or image inputs.

## Dependency updates and hooks

Dependabot checks Bun, GitHub Actions, the Bun base image and the PostgreSQL Compose image weekly. Minor/patch application and tooling updates are grouped separately; major package updates remain individual PRs. Updates are reviewed and pass the normal CI checks; they are not automatically merged. Vulnerability alerts and automatic security update PRs are enabled in the repository.

Direct pushes remain available. `bun install` installs the repository's existing `.githooks` through `prepare`; use `bun run hooks:install` to repair a local installation. Pre-commit validates staged source. Pre-push installs and checks the committed snapshot in a temporary directory, including disposable database tests. CI repeats those checks independently.

TypeScript 7 provides the native `tsc` executable through the `@typescript/native` alias. Vue and ESLint use the official `@typescript/typescript6` compatibility package through the `typescript` alias, following [Microsoft's side-by-side setup](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-60). This keeps the native compiler current without removing the compiler API those tools require.

Vitest 5.0.5 runs with in-memory transforms. Its filesystem-cache path currently passes a Buffer to Vite's string-based source-map reader during Bun database bootstrap. Disabling `fsModuleCache` avoids that startup error while preserving source maps, mocks and the complete test suite; revisit the setting when upgrading the runner.

The CI Compose override uses a named database volume, keeping pipeline tests out of `.data/postgres`. For a local container smoke check, start a separate Compose project with `.docker/compose.ci.yml`, disposable passwords and a free PostgreSQL host port. Pass its image, network and container-side database URL to `bash scripts/smoke-container.sh`; the script removes only its own application container. Tear down the separate project with `docker compose down --volumes` afterwards.
