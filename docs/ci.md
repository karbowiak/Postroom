# CI and container releases

This reference describes the GitHub Actions workflow of Postroom, the container images that it publishes, and dependency updates.

## Contract

### Workflow

The workflow is [`.github/workflows/quality.yml`](../.github/workflows/quality.yml). Its name in GitHub is **CI**.

It runs on each pull request, each push to `main`, each version tag, a manual start, and one time each week.

| Job                          | Checks                                                                |
| ---------------------------- | --------------------------------------------------------------------- |
| Workflow and secret checks   | Validates the workflow files. Scans the full Git history for secrets. |
| Code quality                 | Runs `bun run check` with a disposable PostgreSQL database.           |
| Dependency audit             | Runs `bun audit --audit-level=high`.                                  |
| Container (amd64)            | Builds the image on a native AMD64 runner and tests it.               |
| Container (arm64)            | Builds the image on a native ARM64 runner and tests it.               |
| Publish (amd64 and arm64)    | Pushes each platform image by digest.                                 |
| Publish multi-platform image | Joins both digests under the release tags.                            |

- The container test starts the image with a disposable database. It checks database startup, the sign-in page, and that mail and MCP need authentication.
- The publish jobs run only after all four check jobs pass.
- The publish jobs run only for a push to `main` or a version tag. A pull request never publishes.
- A failed platform stops the release tags.
- Each platform image has a software bill of materials (SBOM) and a build provenance attestation.
- Each action is pinned to a commit SHA.
- Only the publish jobs can write packages. They use the `GITHUB_TOKEN` of the workflow.
- Application credentials are not CI secrets and are not image inputs.

### Images

Images are published to `ghcr.io/karbowiak/postroom` for `linux/amd64` and `linux/arm64`.

| Tag                     | Follows                               |
| ----------------------- | ------------------------------------- |
| `latest`                | The newest successful build of `main` |
| `main`                  | The newest successful build of `main` |
| `sha-<full-commit-sha>` | One source commit                     |
| `1.2.3`, `1.2` and `1`  | The Git tag `v1.2.3`                  |

- A `v0.x` tag does not publish the tag `0`.
- A deployment that must not change needs a registry digest, not a tag.
- The package is private at this time. Run `docker login ghcr.io` with a token that has package read access.

To run a published image, see [Deploy with Docker Compose](deploy.md).

### Release a version

1. Make sure that the **CI** run for `main` is green.
2. Create the tag, for example `git tag v0.2.0`.
3. Push the tag with `git push origin v0.2.0`.
4. Wait for the **CI** run of the tag.
5. Check the summary of the job **Publish multi-platform image**. It lists the published tags.

### Android APK

The [Android APK workflow](../.github/workflows/android.yml) runs on pushes to `main` and on version tags. It builds and verifies a signed APK with JDK 21 and Android SDK 37.

Every successful run uploads a `postroom-android` artifact. On a version tag, the release job attaches `postroom-android.apk` to the GitHub release. Only that job can write release assets.

The workflow builds with UnifiedPush. Set `ANDROID_GOOGLE_SERVICES_JSON` to include Firebase Cloud Messaging as a second route. With the signing secrets unset, the workflow uses the runner’s debug key. See [Install Postroom on Android](android.md#sign-builds-in-github-actions) for the keystore secrets.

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

| Item                               | Default                             |
| ---------------------------------- | ----------------------------------- |
| Bun version in CI and in the image | From `package.json`                 |
| Runner for AMD64                   | `ubuntu-24.04`                      |
| Runner for ARM64                   | `ubuntu-24.04-arm`                  |
| Weekly run                         | Monday, 07:29 UTC                   |
| Concurrent runs for one branch     | The newer run cancels the older run |

## Failure modes

| Failed job                 | Usual cause and action                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------- |
| Dependency audit           | A new advisory. Update the package, or add an override. Run `bun run audit` to confirm. |
| Code quality               | A check fails. Run `bun run check` locally.                                             |
| Workflow and secret checks | A secret is in Git history, or a workflow file is invalid.                              |
| Container                  | The build or the startup fails. Read the container log in the job output.               |
| Publish jobs are skipped   | A check job failed, or the run is a pull request.                                       |

Two known keyboard shortcut strings match the secret scanner. `.gitleaksignore` lists them. No directory is excluded from the scan.

## Source

- Workflow: [`.github/workflows/quality.yml`](../.github/workflows/quality.yml)
- Dependabot: [`.github/dependabot.yml`](../.github/dependabot.yml)
- Image: [`.docker/Dockerfile`](../.docker/Dockerfile)
- Container test: [`scripts/smoke-container.sh`](../scripts/smoke-container.sh) and [`.docker/compose.ci.yml`](../.docker/compose.ci.yml)
- Scanner exceptions: [`.gitleaksignore`](../.gitleaksignore)
