// What the settings fixture routes share: the settings slice, IDs, the audit log and lookups that
// throw the backend's 404s and 422s, and the fixture models and recovery codes.
import type { Schemas } from '../../api/client'
import { flattenAccounts } from '../../data/accounts'
import { FixtureError } from '../server/router'
import type { FixtureStore } from '../store'

type S = Schemas

export const minute = 60_000
export const hour = 60 * minute
export const day = 24 * hour

/** The archive name a backup started at `at` gets: postroom-<UTC time>.tar.age. */
export function backupArchive(at: number) {
  return `postroom-${new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.tar.age`
}

export const tagColors: S['TagColor'][] = ['emerald', 'lime', 'teal', 'sky', 'blue', 'indigo', 'violet', 'fuchsia', 'rose', 'red', 'orange', 'amber', 'neutral']

export function settingsContext(store: FixtureStore) {
  const s = () => store.settings
  const id = () => s().nextId++
  const audit = (action: string, detail: string, target = s().profile.email) => {
    s().audit.unshift({ id: id(), action, actor_email: s().profile.email, target_email: target, detail, created_at: store.now })
  }
  const allAccounts = () => flattenAccounts([...store.mail.accounts, ...s().davAccounts, ...s().groups])
  const accountById = (accountId: number) => {
    const found = allAccounts().find(a => a.id === accountId)
    if (!found) throw new FixtureError(404, 'Account not found')
    return found
  }
  const mailAccount = (accountId: number) => {
    const found = flattenAccounts([...store.mail.accounts, ...s().groups]).find(a => a.id === accountId && a.type === 'mail')
    if (!found) throw new FixtureError(404, 'Mail account not found')
    return found
  }
  const tag = (tagId: number) => {
    const found = store.mail.tags.find(t => t.id === tagId)
    if (!found) throw new FixtureError(404, 'Tag not found')
    return found
  }
  const checkTag = (body: S['EditTag'], except?: number) => {
    const name = body.name.trim()
    if (!name) throw new FixtureError(422, 'Give the tag a name.')
    if (name.length > 40) throw new FixtureError(422, 'Tag names have at most 40 characters.')
    if (!tagColors.includes(body.color)) throw new FixtureError(422, 'Choose one of the tag colors.')
    if (store.mail.tags.some(t => t.id !== except && t.name.toLowerCase() === name.toLowerCase())) throw new FixtureError(409, `A tag named “${name}” already exists.`)
    return name
  }
  const discovered = (kind: 'caldav' | 'carddav') => kind === 'caldav'
    ? [{ name: 'Personal', color: '#10b981', writable: true }, { name: 'Shared', color: '#8b5cf6', writable: false }]
    : [{ name: 'Contacts', color: null, writable: true }]
  const davLogin = (body: { url: string; username: string; password: string }) => {
    if (!/^https?:\/\//.test(body.url.trim())) throw new FixtureError(422, 'Enter the server address, starting with https://.')
    if (!body.username.trim() || !body.password) throw new FixtureError(422, 'Enter the user name and password.')
    if (body.password === 'wrong') throw new FixtureError(401, 'The server rejected the user name or password.')
  }
  const user = (userId: string | number) => {
    const found = s().users.find(u => u.id === String(userId))
    if (!found) throw new FixtureError(404, 'User not found')
    return found
  }

  return { s, id, audit, allAccounts, accountById, mailAccount, tag, checkTag, discovered, davLogin, user }
}
export type SettingsContext = ReturnType<typeof settingsContext>

export const fixtureModels: S['Model'][] = [
  { id: 'qwen3:8b', kind: 'chat', description: 'Local general model', parameters: '8B', size: 5_200_000_000, context: 32_768, structured: true, privacy: 'local' },
  { id: 'llama3.2:3b', kind: 'chat', description: 'Small and fast local model', parameters: '3B', size: 2_000_000_000, context: 131_072, structured: true, privacy: 'local' },
  { id: 'nomic-embed-text', kind: 'embedding', description: 'Local text embeddings, 768 dimensions', parameters: '137M', size: 274_000_000, context: 8_192, privacy: 'local' },
  { id: 'mxbai-embed-large', kind: 'embedding', description: 'Local text embeddings, 1024 dimensions', parameters: '335M', size: 670_000_000, context: 512, privacy: 'local' },
]

export function recoveryCodes() {
  return Array.from({ length: 10 }, (_, i) => `fixt-${(1000 + i * 731).toString(36)}-${(5000 + i * 317).toString(36)}`)
}
