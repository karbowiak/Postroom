import { afterAll, inject } from 'vitest'
import { SQL } from 'bun'
import { randomBytes, randomUUID, createCipheriv } from 'node:crypto'
import { mailServerKey } from '../server/lib/server-identity'
const url = inject('databaseUrl')
if (!new URL(url).pathname.startsWith('/postroom_test_')) {
  throw new Error('Refusing to run tests outside a disposable test database')
}
process.env.DATABASE_URL = url
process.env.DATA_DIR = inject('dataDirectory')
process.env.PUBLIC_URL = 'http://localhost:3010'
process.env.SYNC_ON_START = 'false'
const key = randomBytes(32)
process.env.POSTROOM_MASTER_KEY = key.toString('hex')
process.env.POSTROOM_POSTGRES_TEST_URL = inject('databaseAdminUrl')
const accountId = randomUUID()
const iv = randomBytes(12)
const mail = {
  host: 'mail.example.test',
  port: 993,
  user: 'test@example.test',
  password: 'test-password',
  security: 'tls' as const,
}
const cipher = createCipheriv('aes-256-gcm', key, iv)
cipher.setAAD(Buffer.from('postroom:credentials:v1:' + accountId))
const data = Buffer.concat([cipher.update(JSON.stringify({ mail, nextcloud: null }), 'utf8'), cipher.final()])
const envelope = JSON.stringify({
  v: 1,
  iv: iv.toString('base64'),
  tag: cipher.getAuthTag().toString('base64'),
  data: data.toString('base64'),
})
const sql = new SQL(url, { max: 1 })
try {
  const { initializePostgres } = await import('../server/lib/postgres')
  await initializePostgres()
  await sql.unsafe(
    'TRUNCATE auth.accounts,auth.instance_settings,auth.oauth_clients,auth.login_attempts RESTART IDENTITY CASCADE',
  )
  await sql`INSERT INTO auth.accounts(id,email,server_key,credentials,created_at) VALUES(${accountId},${mail.user},${mailServerKey(mail)},${envelope},${Date.now()})`
  await sql`INSERT INTO auth.instance_settings(key,value) VALUES
  ('mail','{"host":"mail.example.test","port":993}'),('nextcloud',''),
  ('ollama_origins','["http://127.0.0.1:11434","http://localhost:11434","http://[::1]:11434"]')`
  const { seedAccount } = await import('../server/lib/seed-account')
  const { withAccount } = await import('../server/lib/account-context')
  const { transaction } = await import('../server/lib/db')
  await withAccount(accountId, () => transaction(seedAccount))
  const { migrateLegacyMailFor } = await import('../server/lib/mail-migration')
  await migrateLegacyMailFor(accountId)
  const { setDefaultAccount } = await import('../server/lib/postgres')
  setDefaultAccount(accountId)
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
