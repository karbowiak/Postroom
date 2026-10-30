import { Database as BunDatabase } from 'bun:sqlite'
import { existsSync } from 'node:fs'

// Apple's SQLite disables extensions; select the installed SQLite on macOS.
if (process.platform === 'darwin') {
  const library = [
    process.env.SQLITE_LIBRARY_PATH,
    '/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib',
    '/usr/local/opt/sqlite/lib/libsqlite3.dylib',
  ].find(path => path && existsSync(path))
  if (!library) {
    throw new Error('Install SQLite with brew install sqlite or set SQLITE_LIBRARY_PATH to its dylib')
  }
  BunDatabase.setCustomSQLite(library)
}

export default class Database extends BunDatabase {
  pragma(statement: string) {
    return this.query(`PRAGMA ${statement}`).all()
  }
}
