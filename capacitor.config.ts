import type { CapacitorConfig } from '@capacitor/cli'
import { existsSync } from 'node:fs'

const config: CapacitorConfig = {
  appId: 'io.github.karbowiak.postroom',
  appName: 'Postroom',
  webDir: 'android/shell',
  android: {
    includePlugins: [
      '@capacitor/haptics',
      ...(existsSync('android/app/google-services.json') ? ['@capacitor/push-notifications'] : []),
    ],
  },
}

export default config
