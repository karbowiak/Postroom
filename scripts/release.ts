import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

const changelogFile = 'CHANGELOG.md'
const packageFile = 'package.json'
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

function releaseMetadata(version: string, changelog: string, packageVersion: string) {
  const { major, minor, prerelease } = parseVersion(version)
  const [unreleased, ...releases] = changelogSections(changelog)
  const current = releases[0]
  if (unreleased?.version !== 'Unreleased' || current?.version !== version || !current.notes) {
    throw new Error(`Missing a populated ${version} release section immediately below Unreleased.`)
  }
  if (packageVersion !== version) throw new Error(`package.json must match the ${version} tag.`)
  if (new Set(releases.map(release => release.version)).size !== releases.length) {
    throw new Error('CHANGELOG.md contains duplicate release versions.')
  }

  const imageTags = [version]
  if (!prerelease) {
    imageTags.push(`${major}.${minor}`)
    if (major !== '0') imageTags.push(major)
    imageTags.push('latest')
  }
  return { imageTags, prerelease, notes: current.notes }
}

function ciVersionCode(runNumber: string) {
  // Keep the existing release floor and let a later tag upgrade an installed preview.
  const code = 10_000 + Number(runNumber)
  if (!/^[1-9]\d*$/.test(runNumber) || code > 2_100_000_000) {
    throw new Error('Use a positive Actions run number within the Android version code range.')
  }
  return code
}

async function writeCiMetadata(
  path: string,
  version: string,
  code: number,
  { imageTags, prerelease }: { imageTags: string[]; prerelease: boolean },
) {
  await appendFile(
    path,
    [
      `version=${version}`,
      `android-version-code=${code}`,
      `image-tags=${imageTags.join(' ')}`,
      `prerelease=${prerelease}`,
      '',
    ].join('\n'),
  )
}

async function prepareRelease(
  version: string,
  changelog: string,
  packageJson: string,
  packageVersion: string,
) {
  const [unreleased, ...releases] = changelogSections(changelog)
  if (unreleased?.version !== 'Unreleased' || !unreleased.notes) {
    throw new Error('Add release notes under Unreleased before preparing a version.')
  }
  if (
    releases.some(release => release.version === version) ||
    Bun.semver.order(version, packageVersion) <= 0
  ) {
    throw new Error(`Choose a version newer than ${packageVersion}.`)
  }
  const date = new Date().toISOString().slice(0, 10)
  const nextChangelog = changelog.replace(/^## \[Unreleased\][ \t]*$/m, `$&\n\n## [${version}] - ${date}`)
  const nextPackage = packageJson.replace(/^ {2}"version": "[^"]+",$/m, `  "version": "${version}",`)
  if (nextPackage === packageJson) throw new Error('Could not update the version in package.json.')
  releaseMetadata(version, nextChangelog, version)
  await writeFile(changelogFile, nextChangelog)
  await writeFile(packageFile, nextPackage)
  console.log(
    `Commit ${changelogFile} and ${packageFile}, then wait for CI on main.\n\n` +
      `git tag v${version}\ngit push origin v${version}`,
  )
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
  const [version] = positionals
  const { 'github-output': output, 'run-number': runNumber, notes } = values
  if (
    positionals.length > 1 ||
    Boolean(output) !== Boolean(runNumber) ||
    Boolean(notes) !== Boolean(output && version) ||
    (!version && !output)
  ) {
    throw new Error(
      'Use a version to prepare release files, or pass --github-output and --run-number for CI. Pass a version and --notes only for a tagged CI run.',
    )
  }
  const packageJson = await readFile(packageFile, 'utf8')
  const manifest: unknown = JSON.parse(packageJson)
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string'
  ) {
    throw new Error('package.json must contain a version string.')
  }
  const packageVersion = manifest.version
  if (output && runNumber) {
    const code = ciVersionCode(runNumber)
    if (version && notes) {
      const release = releaseMetadata(version, await readFile(changelogFile, 'utf8'), packageVersion)
      await writeFile(notes, `${release.notes}\n`)
      await writeCiMetadata(output, version, code, release)
    } else {
      const separator = parseVersion(packageVersion).prerelease ? '.' : '-'
      const buildVersion = `${packageVersion}${separator}build.${runNumber}`
      parseVersion(buildVersion)
      await writeCiMetadata(output, buildVersion, code, { imageTags: [], prerelease: true })
    }
    return
  }
  parseVersion(version)
  await prepareRelease(version, await readFile(changelogFile, 'utf8'), packageJson, packageVersion)
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
