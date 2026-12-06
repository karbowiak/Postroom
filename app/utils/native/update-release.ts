const repository = 'https://github.com/karbowiak/Postroom'
export const androidReleasesPage = `${repository}/releases/tag/app-latest`
export const androidUpdateInterval = 3 * 60 * 60 * 1000

const core = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
const stableTag = new RegExp(`^(?:app-)?v${core}$`)
const versionName = new RegExp(`^${core}(-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$`)

export type AndroidRelease = {
  tag: string
  version: string
  versionCode?: number
  notes: string
}

export type AndroidUpdateCheck = {
  version: string
  code: number
  release?: unknown
  skippedVersion?: string
}

export type UpdateProgress =
  { stage: 'downloading'; percent: number | null } | { stage: 'verifying' | 'permission' | 'installer' }

export const androidReleasePage = (tag: string) => `${repository}/releases/tag/${tag}`

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

export function parseAndroidRelease(value: unknown): AndroidRelease | null {
  if (!record(value) || value.prerelease !== false || value.draft !== false) return null
  const tag = value.tag_name
  if (typeof tag !== 'string' || tag.length > (tag.startsWith('app-') ? 133 : 129) || !stableTag.test(tag)) {
    return null
  }
  const assets: unknown[] = Array.isArray(value.assets) ? value.assets : []
  const url = `${repository}/releases/download/${tag}/postroom-android.apk`
  const apk = assets.find(
    asset =>
      record(asset) &&
      asset.name === 'postroom-android.apk' &&
      asset.state === 'uploaded' &&
      asset.browser_download_url === url,
  )
  if (!record(apk)) return null
  const label = typeof apk.label === 'string' ? /^versionCode=([1-9]\d{0,9})$/.exec(apk.label) : null
  const code = Number(label?.[1])
  const versionCode = code <= 2_100_000_000 ? code : undefined
  if (tag.startsWith('app-') && versionCode === undefined) return null
  return {
    tag,
    version: tag.slice(tag.indexOf('v') + 1),
    versionCode,
    notes: typeof value.body === 'string' ? value.body.trim() : '',
  }
}

export function isNewAndroidRelease(installed: { version: string; code: number }, release: AndroidRelease) {
  if (release.versionCode !== undefined && release.versionCode <= installed.code) return false
  const current = versionName.exec(installed.version)
  const candidate = stableTag.exec(release.tag)
  if (!current || !candidate) return false
  for (const index of [1, 2, 3]) {
    const previous = BigInt(current[index]!)
    const next = BigInt(candidate[index]!)
    if (previous !== next) return next > previous
  }
  return Boolean(current[4])
}
