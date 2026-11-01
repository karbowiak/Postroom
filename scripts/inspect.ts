import { imapClient } from '../server/lib/mail'
import { davClient } from '../server/lib/dav'
import { safeError } from '../server/lib/db'
import { initializeScriptDatabase } from './lib/database-runtime'

await initializeScriptDatabase()

const client = await imapClient()
try {
  await client.connect()
  const folders = await client.list()
  console.log(
    JSON.stringify({ imap: 'connected', folders: folders.filter(f => !f.flags.has('\\Noselect')).length }),
  )
} catch (error) {
  console.log(JSON.stringify({ imap: 'error', error: safeError(error) }))
  process.exitCode = 1
} finally {
  await client.logout().catch(() => client.close())
}
for (const kind of ['caldav', 'carddav'] as const) {
  try {
    const dav = await davClient(kind)
    const collections = kind === 'caldav' ? await dav.fetchCalendars() : await dav.fetchAddressBooks()
    console.log(JSON.stringify({ source: kind, status: 'connected', collections: collections.length }))
  } catch (error) {
    console.log(JSON.stringify({ source: kind, status: 'error', error: safeError(error) }))
    process.exitCode = 1
  }
}
