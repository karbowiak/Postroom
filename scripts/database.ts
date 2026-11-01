import 'dotenv/config'
import { postgres, initializePostgres, closePostgres } from '../server/lib/postgres'
import { postgresMigrationStatus } from '../server/database/postgres/migrator'
import { provisionDatabase } from './lib/provision-postgres'
const args = process.argv.slice(2).filter(argument => argument !== '--')
const command = args[0] || 'status'
try {
  switch (command) {
    case 'status':
      console.log(JSON.stringify(await postgresMigrationStatus(postgres()), null, 2))
      break
    case 'migrate':
      console.log(JSON.stringify(await initializePostgres(), null, 2))
      break
    case 'provision': {
      if (!process.env.DATABASE_ADMIN_URL || !process.env.POSTROOM_DATABASE_PASSWORD) {
        throw new Error('DATABASE_ADMIN_URL and POSTROOM_DATABASE_PASSWORD are required')
      }
      await provisionDatabase(process.env.DATABASE_ADMIN_URL, process.env.POSTROOM_DATABASE_PASSWORD)
      console.log('Application role and PostgreSQL extensions are ready.')
      break
    }
    default:
      throw new Error('Usage: bun scripts/database.ts status|migrate|provision')
  }
} finally {
  await closePostgres()
}
