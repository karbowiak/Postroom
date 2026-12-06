# CI and container releases

This reference describes Postroom’s GitHub Actions checks, container images, Android APKs, desktop installers, and releases.

## Contract

### Workflow

The **CI** workflow is [`.github/workflows/quality.yml`](../.github/workflows/quality.yml).

| Trigger                               | Checks | Build and smoke-test both images | Build installers | Publish images and release |
| ------------------------------------- | ------ | -------------------------------- | ---------------- | -------------------------- |
| Pull request or push to `main`        | Yes    |                                  |                  |                            |
| Weekly schedule or manual run         | Yes    | Yes                              | Yes              |                            |
| Push a version tag matching `v[0-9]*` | Yes    | Yes                              | Yes              | Yes                        |

The workflow runs actionlint, Gitleaks, the dependency audit, the lint baseline, Prettier, ESLint, Stylelint, TypeScript, and Vitest in parallel jobs. Each of the six Vitest shards starts its own disposable PostgreSQL service. The format and lint job saves Bun’s package cache for later runs. The other jobs can restore it.

The container smoke test checks database startup, the sign-in page, and authentication for mail and MCP. Each tested platform image includes a software bill of materials (SBOM) and a build provenance attestation.

The publish job waits for all checks, both container builds and smoke tests, the signed APK, all desktop builds, and changelog validation. It pushes each tested image by digest and creates the multi-platform manifest. The GitHub Release job runs after the manifest publishes.

Actions use pinned commit SHAs. The publish job has package write access. The release job has release write access through `GITHUB_TOKEN`.

### Images

Images are published to `ghcr.io/karbowiak/postroom` for `linux/amd64` and `linux/arm64`.

| Git tag       | Image tags                    |
| ------------- | ----------------------------- |
| `v1.2.3`      | `1.2.3`, `1.2`, `1`, `latest` |
| `v0.2.3`      | `0.2.3`, `0.2`, `latest`      |
| `v1.2.3-rc.1` | `1.2.3-rc.1`                  |

The workflow has retired the `main` and `sha-<full-commit-sha>` image tags. Any existing copies remain at their last published build. Pin a registry digest to keep a deployment on the exact image.

The package is private at this time. Run `docker login ghcr.io` with a token that has package read access.

To run a published image, see [Deploy with Docker Compose](deploy.md).

### Test installers before release

Start a manual build from `main` with GitHub CLI.

```sh
gh workflow run quality.yml --ref main
```

Manual and weekly runs build the APK and desktop installers as pre-releases. For example, CI builds package version `0.1.2` as `0.1.2-build.42` on run 42. For a package version that already has a pre-release suffix, CI appends `.build.42`.

Download `postroom-android` and the `postroom-desktop-*` bundles from the run’s **Artifacts** section. GitHub keeps these artifacts for seven days. These runs skip image publishing, the GitHub Release, and desktop updater artifacts, including `latest.json`.

### Release a version

Follow the [release procedure](development.md#release-a-version) to prepare and push the tag. The tag must match `package.json` and the first version section under **Unreleased** in [`CHANGELOG.md`](../CHANGELOG.md).

After CI succeeds, the GitHub Release **Postroom X.Y.Z** contains that version’s changelog, installation steps, versioned image reference, Android APK, and desktop installers. For a tag with a pre-release suffix, GitHub marks the release as a pre-release and CI publishes only the exact image tag.

### Android APK

The [Android APK workflow](../.github/workflows/android.yml) builds and verifies the signed APK with JDK 21 and Android SDK 37. The **CI** workflow calls it for version tags, manual runs, and the weekly schedule.

The APK version name is the tag without the `v` on tag runs and the generated pre-release version on manual and weekly runs. The version code is 10,000 plus the CI run number for both builds and releases. Re-running a job keeps the code. A later tagged build can upgrade an earlier preview.

The workflow builds with UnifiedPush. Set `ANDROID_GOOGLE_SERVICES_JSON` to include Firebase Cloud Messaging as a second route. Installer builds require all four [Android signing secrets](android.md#sign-builds-in-github-actions).

### Desktop installers

The **CI** workflow tests and builds the Tauri shell on macOS, Windows, and Linux for version tags, manual runs, and the weekly schedule. The macOS disk image contains both Apple silicon and Intel builds. Windows gets an x64 installer. Linux gets x64 AppImage and Debian packages.

The release notes report the macOS and Windows signature status. Set the platform’s [desktop signing secrets](desktop.md#sign-builds-in-github-actions) to sign later releases.

Stable tags require the [Tauri updater signing secrets and public key](desktop.md#sign-updater-artifacts). The workflow adds the update artifacts, signatures, and a `latest.json` manifest with the release changelog. Pre-release tags publish installers without an update manifest.

### Dependency updates

Dependabot checks these sources each Monday:

| Source               | Grouping                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------ |
| Bun packages         | Minor and patch updates in two groups: runtime and tooling. Each major update is separate. |
| GitHub Actions       | One group                                                                                  |
| The Bun base image   | Separate                                                                                   |
| The PostgreSQL image | Separate                                                                                   |

- Updates are pull requests. They run the normal checks and are not merged automatically.
- The audit job fails on a high or critical advisory. The weekly run finds new advisories in unchanged code.
- An `overrides` entry in `package.json` replaces a transitive dependency when its parent has no fixed release.

### Local container check

1. Set disposable database passwords and a free `POSTROOM_POSTGRES_PORT`.
2. Start PostgreSQL with `docker compose -p postroom-ci -f docker-compose.yml -f .docker/compose.ci.yml up -d --wait postgres`.
3. Build the image with `docker build -f .docker/Dockerfile -t postroom:ci .`.
4. Set `POSTROOM_SMOKE_DATABASE_URL` to the disposable app connection using hostname `postgres` and port `5432`.
5. Run `bash scripts/smoke-container.sh postroom:ci postroom-ci_default`.
6. Remove the project with `docker compose -p postroom-ci -f docker-compose.yml -f .docker/compose.ci.yml down --volumes`.
7. Remove the test image with `docker image rm postroom:ci`.

The script removes only its own app container.

## Defaults

| Item                                           | Default                             |
| ---------------------------------------------- | ----------------------------------- |
| Bun version in CI and in the image             | From `package.json`                 |
| Runner for AMD64                               | `ubuntu-24.04`                      |
| Runner for ARM64                               | `ubuntu-24.04-arm`                  |
| Weekly run                                     | Monday, 07:29 UTC                   |
| Concurrent runs of the same kind on one branch | The newer run cancels the older run |

## Failure modes

| Failed job                   | Usual cause and action                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| Dependency audit             | A new advisory. Update the package, or add an override. Run `bun run audit` to confirm.         |
| Format, lint, types or tests | A check fails. Run `bun run check` locally.                                                     |
| Workflow and secret checks   | A secret is in Git history, or a workflow file is invalid.                                      |
| Container                    | The build or the startup fails. Read the container log in the job output.                       |
| Build version                | The package version or tag metadata is invalid. Check the version job log.                      |
| Signed APK                   | A signing secret is missing, or Gradle or signature verification failed. Check the APK job log. |
| Publish jobs are skipped     | A required check or build failed, or the run has no version tag push.                           |

Two known keyboard shortcut strings match the secret scanner. `.gitleaksignore` lists them. No directory is excluded from the scan.

## Source

- Workflow: [`.github/workflows/quality.yml`](../.github/workflows/quality.yml)
- Dependabot: [`.github/dependabot.yml`](../.github/dependabot.yml)
- Image: [`.docker/Dockerfile`](../.docker/Dockerfile)
- Container test: [`scripts/smoke-container.sh`](../scripts/smoke-container.sh) and [`.docker/compose.ci.yml`](../.docker/compose.ci.yml)
- Scanner exceptions: [`.gitleaksignore`](../.gitleaksignore)
