// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { isNewAndroidRelease, parseAndroidRelease } from '../app/utils/native/update-release'

const release = {
  tag_name: 'v1.10.0',
  body: '### Added\n- Update notes',
  draft: false,
  prerelease: false,
  assets: [
    {
      name: 'postroom-android.apk',
      browser_download_url:
        'https://github.com/karbowiak/Postroom/releases/download/v1.10.0/postroom-android.apk',
      state: 'uploaded',
      label: 'versionCode=10007',
    },
  ],
}

describe('Android release metadata', () => {
  it('uses the verified workflow version code and preserves notes as text', () => {
    expect(parseAndroidRelease(release)).toEqual({
      tag: 'v1.10.0',
      version: '1.10.0',
      versionCode: 10007,
      notes: '### Added\n- Update notes',
    })
  })

  it('accepts a legacy release without an asset label', () => {
    const apk = { ...release.assets[0], label: '' }
    expect(parseAndroidRelease({ ...release, assets: [apk] })?.versionCode).toBeUndefined()
  })

  it.each([
    { draft: true },
    { prerelease: true },
    { tag_name: 'v1.10.0-rc.1' },
    { tag_name: 'v1.010.0' },
    { assets: [] },
    { assets: [{ ...release.assets[0], state: 'new' }] },
    { assets: [{ ...release.assets[0], browser_download_url: 'https://example.test/postroom-android.apk' }] },
    {
      assets: [
        {
          ...release.assets[0],
          browser_download_url:
            'https://github.com/other/Postroom/releases/download/v1.10.0/postroom-android.apk',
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
