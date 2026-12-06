import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import {
  androidReleasePage,
  isNewAndroidRelease,
  parseAndroidRelease,
  type AndroidRelease,
  type AndroidUpdateCheck,
  type UpdateProgress,
} from './update-release'

interface PostroomUpdatesPlugin {
  checkForUpdate(): Promise<AndroidUpdateCheck>
  skip(options: { version: string }): Promise<void>
  install(options: { tag: string; versionCode?: number }): Promise<{ cancelled: boolean }>
  addListener(
    event: 'updateProgress',
    callback: (event: UpdateProgress) => void,
  ): Promise<PluginListenerHandle>
}

const PostroomUpdates = registerPlugin<PostroomUpdatesPlugin>('PostroomUpdates')

export const androidUpdates = {
  async check() {
    const installed = await PostroomUpdates.checkForUpdate()
    const release = parseAndroidRelease(installed.release)
    if (!release || !isNewAndroidRelease(installed, release)) return null
    return { release, skipped: installed.skippedVersion === release.version }
  },
  skip: (release: AndroidRelease) => PostroomUpdates.skip({ version: release.version }),
  async install(
    release: AndroidRelease,
    onProgress: (progress: UpdateProgress) => void,
    openExternal: (url: string) => Promise<unknown>,
  ) {
    let handle: PluginListenerHandle | undefined
    try {
      handle = await PostroomUpdates.addListener('updateProgress', onProgress)
      const { cancelled } = await PostroomUpdates.install({
        tag: release.tag,
        versionCode: release.versionCode,
      })
      return cancelled ? 'cancelled' : 'installed'
    } catch {
      await openExternal(androidReleasePage(release.tag))
      return 'browser'
    } finally {
      await handle?.remove().catch(() => {})
    }
  },
}
