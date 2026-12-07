import { isInterfaceTest } from './tests/test-environment.ts'
import { defineConfig } from 'vitest/config'
import { globSync, readFileSync } from 'node:fs'
import vue from '@vitejs/plugin-vue'
import { createRequire } from 'node:module'
// Match Nitro's H3 runtime and Nuxt's generated types, rather than a transitive H3 major at the root.
const nitroRequire = createRequire(createRequire(import.meta.url).resolve('@nuxt/nitro-server/package.json'))
const allTests = globSync('tests/**/*.test.ts')
const uiTests: string[] = []
const serverTests: string[] = []
for (const path of allTests) {
  const group = isInterfaceTest(readFileSync(path, 'utf8')) ? uiTests : serverTests
  group.push(path)
}
export default defineConfig({
  plugins: [vue()],
  resolve: { alias: { '~': new URL('./app', import.meta.url).pathname, h3: nitroRequire.resolve('h3') } },
  test: {
    // Vitest 5's disk cache hands Buffers to Vite's source-map reader during global setup.
    // In-memory transforms preserve stack traces and work with Bun's PostgreSQL bootstrap.
    fsModuleCache: false,
    projects: [
      {
        extends: true,
        test: {
          name: 'server',
          include: serverTests,
          globalSetup: ['tests/postgres-setup.ts'],
          setupFiles: ['tests/postgres-fixture.ts'],
        },
      },
      { extends: true, test: { name: 'ui', include: uiTests, globalSetup: [], setupFiles: [] } },
    ],
    maxWorkers: 1,
    server: { deps: { inline: ['zod'] } },
    env: {
      PUBLIC_URL: 'http://localhost:3010',
      SYNC_ON_START: 'false',
      // Test databases are disposable; a developer's .env may turn migrations off for a shared database.
      POSTROOM_APPLY_MIGRATIONS: 'true',
    },
  },
})
