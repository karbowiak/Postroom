import { defineConfig } from 'vitest/config'
import { globSync, readFileSync } from 'node:fs'
import vue from '@vitejs/plugin-vue'
const allTests = globSync('tests/**/*.test.ts')
const uiTests = allTests.filter(path => readFileSync(path, 'utf8').includes('@vitest-environment happy-dom'))
const serverTests = allTests.filter(path => !uiTests.includes(path))
process.env.PUBLIC_URL = 'http://localhost:3010'
process.env.SYNC_ON_START = 'false'
export default defineConfig({
  plugins: [vue()],
  resolve: { alias: { '~': new URL('./app', import.meta.url).pathname } },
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
      PUBLIC_URL: process.env.PUBLIC_URL,
      SYNC_ON_START: 'false',
    },
  },
})
