import { defineConfig } from 'vitest/config'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vue from '@vitejs/plugin-vue'
const directory = mkdtempSync(join(tmpdir(), 'imapmcp-tests-'))
process.env.DATABASE_PATH = join(directory, 'test.sqlite')
process.env.PUBLIC_URL = 'http://localhost:3010'
process.env.SYNC_ON_START = 'false'
export default defineConfig({
  plugins: [vue()],
  resolve: { alias: { '~': new URL('./app', import.meta.url).pathname } },
  test: {
    include: ['tests/**/*.test.ts'],
    maxWorkers: 1,
    server: { deps: { inline: ['zod'] } },
    env: {
      DATABASE_PATH: process.env.DATABASE_PATH,
      PUBLIC_URL: process.env.PUBLIC_URL,
      SYNC_ON_START: 'false',
    },
  },
})
