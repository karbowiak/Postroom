import { db } from './db'

/** Raw account settings; each domain owns validation and its fallback policy. */
export async function readSetting(key: string): Promise<string | null> {
  const row = await db().prepare('SELECT value FROM app_settings WHERE key=?').get<{ value: string }>(key)
  return row?.value ?? null
}

export async function writeSetting(key: string, value: unknown) {
  await db()
    .prepare(
      `INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?)
       ON CONFLICT(account_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
    )
    .run(key, JSON.stringify(value), Date.now())
}
