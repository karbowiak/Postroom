import { afterAll, inject } from 'vitest'
import { SQL } from 'bun'
import { randomBytes } from 'node:crypto'
const url = inject('databaseUrl')
if (!new URL(url).pathname.startsWith('/postroom_test_')) {
  throw new Error('Refusing to run tests outside a disposable test database')
}
process.env.DATABASE_URL = url
process.env.DATA_DIR = inject('dataDirectory')
process.env.PUBLIC_URL = 'http://localhost:3010'
process.env.SYNC_ON_START = 'false'
process.env.POSTROOM_MASTER_KEY = randomBytes(32).toString('hex')
process.env.POSTROOM_POSTGRES_TEST_URL = inject('databaseAdminUrl')
const sql = new SQL(url, { max: 1 })
try {
  const { initializePostgres } = await import('../server/lib/postgres')
  await initializePostgres()
  await sql.unsafe(
    'TRUNCATE auth.accounts,auth.instance_settings,auth.oauth_clients,auth.login_attempts RESTART IDENTITY CASCADE',
  )
  await sql`INSERT INTO auth.instance_settings(key,value) VALUES
  ('mail','{"host":"mail.example.test","port":993}'),('nextcloud',''),
  ('ollama_origins','["http://127.0.0.1:11434","http://localhost:11434","http://[::1]:11434"]')`
  const { createTestAccount } = await import('./helpers/accounts')
  const account = await createTestAccount({
    host: 'mail.example.test',
    port: 993,
    user: 'test@example.test',
    password: 'test-password',
  })
  const { setDefaultAccount } = await import('../server/lib/postgres')
  setDefaultAccount(account.id)
} finally {
  await sql.close()
}
afterAll(async () => {
  const { closePostgres } = await import('../server/lib/postgres')
  await closePostgres()
})
declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string
    databaseAdminUrl: string
    dataDirectory: string
  }
}
