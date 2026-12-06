// Vitest runs under Bun as `node`, and Bun does not load .env in that mode, so read it here.
import 'dotenv/config'
import { SQL } from 'bun'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'
import { provisionDatabase } from '../scripts/lib/provision-postgres'
export default async function setup(project: TestProject) {
  const adminUrl = process.env.POSTROOM_TEST_ADMIN_URL || process.env.DATABASE_ADMIN_URL
  if (!adminUrl) {
    throw new Error(
      'Tests require POSTROOM_TEST_ADMIN_URL or DATABASE_ADMIN_URL to provision a disposable PostgreSQL database',
    )
  }
  const password = process.env.POSTROOM_DATABASE_PASSWORD
  if (!password) throw new Error('POSTROOM_DATABASE_PASSWORD is required for the isolated test role')
  await provisionDatabase(adminUrl, password)
  const admin = new SQL(adminUrl, { max: 1 })
  const name = 'postroom_test_' + randomBytes(10).toString('hex')
  const directory = mkdtempSync(join(tmpdir(), 'postroom-test-data-'))
  try {
    await admin.unsafe('CREATE DATABASE ' + name + ' OWNER postroom_app')
    const adminTarget = new URL(adminUrl)
    adminTarget.pathname = '/' + name
    const target = new URL(adminTarget)
    target.username = 'postroom_app'
    target.password = password
    await provisionDatabase(adminTarget.href, password)
    project.provide('databaseUrl', target.href)
    project.provide('databaseAdminUrl', adminTarget.href)
    project.provide('dataDirectory', directory)
  } catch (error) {
    await admin.unsafe('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)')
    await admin.close()
    throw error
  }
  return async () => {
    try {
      await admin.unsafe('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)')
    } finally {
      await admin.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }
}
