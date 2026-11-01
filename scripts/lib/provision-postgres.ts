import { SQL } from 'bun'
export async function provisionDatabase(adminUrl: string, applicationPassword: string) {
  if (!applicationPassword) throw new Error('An application database password is required')
  const admin = new SQL(adminUrl, { max: 1 })
  try {
    for (const name of ['vector', 'unaccent', 'citext', 'btree_gin', 'pg_trgm', 'pg_stat_statements']) {
      await admin.unsafe('CREATE EXTENSION IF NOT EXISTS ' + name)
    }
    const access = await Bun.file(new URL('../../.docker/postgres/access.sql', import.meta.url)).text()
    await admin.begin(async transaction => {
      await transaction.unsafe('SET LOCAL pg_stat_statements.track_utility=off')
      await transaction`SELECT set_config('postroom.application_password',${applicationPassword},true)`
      await transaction.unsafe(access).simple()
    })
  } finally {
    await admin.close()
  }
}
