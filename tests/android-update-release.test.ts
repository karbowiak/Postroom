// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import {
  androidReleasePage,
  androidReleasesPage,
  isNewAndroidRelease,
  parseAndroidRelease,
} from '../app/utils/native/update-release'

const release = {
  tag_name: 'app-v1.10.0',
  body: '### Added\n- Update notes',
  draft: false,
  prerelease: false,
  assets: [
    {
      name: 'postroom-android.apk',
      browser_download_url:
        'https://github.com/karbowiak/Postroom/releases/download/app-v1.10.0/postroom-android.apk',
      state: 'uploaded',
      label: 'versionCode=10007',
    },
  ],
}

describe('Android release metadata', () => {
  it('links to the app channel and the exact selected app release', () => {
    const repository = 'https://github.com/karbowiak/Postroom'
    expect(androidReleasesPage).toBe(`${repository}/releases/tag/app-latest`)
    expect(androidReleasePage(release.tag_name)).toBe(`${repository}/releases/tag/app-v1.10.0`)
  })

  it('uses the verified workflow version code and preserves notes as text', () => {
    expect(parseAndroidRelease(release)).toEqual({
      tag: 'app-v1.10.0',
      version: '1.10.0',
      versionCode: 10007,
      notes: '### Added\n- Update notes',
    })
  })

  it('accepts the compatibility release and older combined releases without a code label', () => {
    const tag = 'v0.1.6'
    const apk = {
      ...release.assets[0],
      browser_download_url: release.assets[0]!.browser_download_url.replace('app-v1.10.0', tag),
    }
    const legacy = { ...release, tag_name: tag, assets: [apk] }
    expect(parseAndroidRelease(legacy)).toMatchObject({ tag, version: '0.1.6', versionCode: 10007 })
    expect(parseAndroidRelease({ ...legacy, assets: [{ ...apk, label: '' }] })?.versionCode).toBeUndefined()
  })

  it.each([
    { draft: true },
    { prerelease: true },
    { tag_name: 'app-v1.10.0-rc.1' },
    { tag_name: 'app-v1.010.0' },
    { tag_name: 'v1.10.0', assets: [] },
    { assets: [] },
    { assets: [{ ...release.assets[0], label: 'versionCode=2100000001' }] },
    { assets: [{ ...release.assets[0], label: '' }] },
    { assets: [{ ...release.assets[0], state: 'new' }] },
    { assets: [{ ...release.assets[0], browser_download_url: 'https://example.test/postroom-android.apk' }] },
    {
      assets: [
        {
          ...release.assets[0],
          browser_download_url:
            'https://github.com/other/Postroom/releases/download/app-v1.10.0/postroom-android.apk',
        },
      ],
    },
  ])('ignores an ineligible release with %j', overrides => {
    expect(parseAndroidRelease({ ...release, ...overrides })).toBeNull()
  })

  it.each([
    ['1.9.9', 10006, true],
    ['1.10.0-rc.2', 10006, true],
    ['1.9.9', 10007, false],
    ['1.9.9', 10008, false],
    ['1.10.0', 10006, false],
    ['1.10.0+local', 10006, false],
    ['1.10.1', 10006, false],
    ['local', 1, false],
  ])('compares installed %s with Android version code %d', (version, code, available) => {
    expect(isNewAndroidRelease({ version, code }, parseAndroidRelease(release)!)).toBe(available)
  })
})
