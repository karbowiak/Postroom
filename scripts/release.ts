import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

const releaseFiles = {
  server: { changelog: 'CHANGELOG.md', manifest: 'package.json', prefix: 'v' },
  app: { changelog: 'CHANGELOG-apps.md', manifest: 'src-tauri/tauri.conf.json', prefix: 'app-v' },
} as const
type ReleaseKind = keyof typeof releaseFiles
const bridgeVersion = '0.1.5'
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

function parseVersion(version: string) {
  const match = versionPattern.exec(version)
  const prerelease = match?.[4]
  if (!match || version.length > 128 || prerelease?.split('.').some(part => /^0\d+$/.test(part))) {
    throw new Error('Use X.Y.Z or X.Y.Z-prerelease with at most 128 characters.')
  }
  return { major: match[1], minor: match[2], prerelease: Boolean(prerelease) }
}

function changelogSections(changelog: string) {
  const headings = [...changelog.matchAll(/^## \[([^\]]+)\](?: - \d{4}-\d{2}-\d{2})?[ \t]*$/gm)]
  return headings.map((heading, index) => ({
    version: heading[1],
    notes: changelog.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim(),
  }))
}

function releaseMetadata(kind: ReleaseKind, version: string, changelog: string, manifestVersion: string) {
  const { major, minor, prerelease } = parseVersion(version)
  const [unreleased, ...releases] = changelogSections(changelog)
  const current = releases[0]
  if (unreleased?.version !== 'Unreleased' || current?.version !== version || !current.notes) {
    throw new Error(`Missing a populated ${version} release section immediately below Unreleased.`)
  }
  const { manifest, prefix, changelog: changelogFile } = releaseFiles[kind]
  if (manifestVersion !== version) throw new Error(`${manifest} must match the ${prefix}${version} tag.`)
  if (new Set(releases.map(release => release.version)).size !== releases.length) {
    throw new Error(`${changelogFile} contains duplicate release versions.`)
  }

  const imageTags = kind === 'server' ? [version] : []
  if (kind === 'server' && !prerelease) {
    imageTags.push(`${major}.${minor}`)
    if (major !== '0') imageTags.push(major)
    imageTags.push('latest')
  }
  return { imageTags, prerelease, notes: current.notes }
}

function ciVersionCode(runNumber: string) {
  // Keep the previous release codes below the run-number sequence.
  const code = 10_000 + Number(runNumber)
  if (!/^[1-9]\d*$/.test(runNumber) || code > 2_100_000_000) {
    throw new Error('Use a positive Actions run number within the Android version code range.')
  }
  return code
}

async function prepareRelease(
  kind: ReleaseKind,
  version: string,
  changelog: string,
  manifest: string,
  manifestVersion: string,
) {
  const [unreleased, ...releases] = changelogSections(changelog)
  if (unreleased?.version !== 'Unreleased' || !unreleased.notes) {
    throw new Error('Add release notes under Unreleased before preparing a version.')
  }
  if (
    releases.some(release => release.version === version) ||
    Bun.semver.order(version, manifestVersion) <= 0
  ) {
    throw new Error(`Choose a version newer than ${manifestVersion}.`)
  }
  if (
    kind === 'app' &&
    Bun.semver.order(manifestVersion, bridgeVersion) < 0 &&
    Bun.semver.order(version, bridgeVersion) > 0
  ) {
    throw new Error(`Prepare app-v${bridgeVersion} before preparing a later app version.`)
  }
  const { changelog: changelogFile, manifest: manifestFile, prefix } = releaseFiles[kind]
  const date = new Date().toISOString().slice(0, 10)
  const nextChangelog = changelog.replace(/^## \[Unreleased\][ \t]*$/m, `$&\n\n## [${version}] - ${date}`)
  const nextManifest = manifest.replace(/^ {2}"version": "[^"]+",$/m, `  "version": "${version}",`)
  if (nextManifest === manifest) throw new Error(`Could not update the version in ${manifestFile}.`)
  releaseMetadata(kind, version, nextChangelog, version)
  await writeFile(changelogFile, nextChangelog)
  await writeFile(manifestFile, nextManifest)
  console.log(
    `Commit ${changelogFile} and ${manifestFile}, then wait for CI on main.\n\n` +
      `git tag ${prefix}${version}\ngit push origin ${prefix}${version}`,
  )
}

function manifestVersion(content: string, path: string) {
  const manifest: unknown = JSON.parse(content)
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string'
  ) {
    throw new Error(`${path} must contain a version string.`)
  }
  return manifest.version
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'github-output': { type: 'string' },
      notes: { type: 'string' },
      'run-number': { type: 'string' },
    },
  })
  const [kind, version] = positionals
  const { 'github-output': output, 'run-number': runNumber, notes } = values
  const isCi = output !== undefined || runNumber !== undefined || notes !== undefined
  if (
    positionals.length !== 2 ||
    (kind !== 'server' && kind !== 'app') ||
    (isCi && (!output || !notes || (kind === 'app' ? !runNumber : runNumber !== undefined)))
  ) {
    throw new Error(
      'Usage: bun scripts/release.ts <server|app> X.Y.Z [--github-output PATH --notes PATH (app: --run-number NUMBER)]',
    )
  }
  parseVersion(version)
  if (kind === 'server' && version === bridgeVersion) {
    throw new Error(`v${bridgeVersion} is reserved for the installed-app update bridge.`)
  }
  const files = releaseFiles[kind]
  const changelog = await readFile(files.changelog, 'utf8')
  const manifest = await readFile(files.manifest, 'utf8')
  const currentVersion = manifestVersion(manifest, files.manifest)
  if (output && notes) {
    const release = releaseMetadata(kind, version, changelog, currentVersion)
    const build = runNumber
      ? `android-version-code=${ciVersionCode(runNumber)}`
      : `image-tags=${release.imageTags.join(' ')}`
    await writeFile(notes, `${release.notes}\n`)
    await appendFile(output, [`version=${version}`, build, `prerelease=${release.prerelease}`, ''].join('\n'))
    return
  }
  await prepareRelease(kind, version, changelog, manifest, currentVersion)
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
