// Settings fixtures: synthetic data in the contract's shapes, and the routes that serve them (one file
// per section in fixtures/settings/).
// Every person, address, host and key is fictional (.example domains). Account and tag writes
// change the mail slice (store.mail.accounts, store.mail.tags), so Mail sees them.
import type { Schemas } from '../api/client'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'
import { accountRoutes } from './settings/account'
import { adminRoutes } from './settings/admin'
import { aiRoutes } from './settings/ai'
import { mailSettingsRoutes } from './settings/mail'
import { appearanceRoutes } from './settings/appearance'
import { notificationsRoutes } from './settings/notifications'
import { tagsRoutes } from './settings/tags'
import { davRoutes } from './settings/dav'
import { presetRoutes } from './settings/presets'
import { backupArchive, settingsContext } from './settings/context'

type S = Schemas

/**
 * A QR-shaped SVG in the backend's form (the `qrcode` crate: white background, one path of
 * `M x y h w v h H x Z` squares). Finder patterns and a pattern seeded by the text; it is synthetic
 * and does not decode.
 */
export function fixtureQrSvg(text: string, modules = 25, unit = 8) {
  const quiet = 4
  const size = (modules + quiet * 2) * unit
  let seed = [...text].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 7)
  const random = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32
  const finder = (x: number, y: number, ox: number, oy: number) => {
    const dx = x - ox, dy = y - oy
    if (dx < 0 || dy < 0 || dx > 6 || dy > 6) return null
    return dx === 0 || dy === 0 || dx === 6 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4)
  }
  let d = ''
  for (let y = 0; y < modules; y++) for (let x = 0; x < modules; x++) {
    const corner = finder(x, y, 0, 0) ?? finder(x, y, modules - 7, 0) ?? finder(x, y, 0, modules - 7)
    const near = (x < 8 && y < 8) || (x >= modules - 8 && y < 8) || (x < 8 && y >= modules - 8)
    const dark = corner ?? (near ? false : random() < 0.5)
    if (dark) d += `M${(x + quiet) * unit} ${(y + quiet) * unit}h${unit}v${unit}H${(x + quiet) * unit}Z`
  }
  return `<?xml version="1.0" standalone="yes"?><svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path d="M0 0h${size}v${size}H0z" fill="#fff"/><path fill="#000" d="${d}"/></svg>`
}

export interface SettingsFixture {
  profile: S['Profile']
  password: string
  sessions: S['DeviceSession'][]
  users: S['UserSummary'][]
  invites: S['Invitation'][]
  admin: S['Settings']
  /** The server's backups (fixtures/settings/admin.ts): Back up now queues one. */
  backups: S['BackupStatus']
  audit: S['AuditEntry'][]
  classifier: S['ClassifierSettings']
  highlights: S['HighlightSettings']
  connection: S['ConnectionInfo']
  embeddings: S['EmbeddingSettings']
  senders: S['SavedSender'][]
  compose: S['ComposeSettings']
  openpgp: Record<number, S['PublicKeyView'][]>
  reporter: Record<number, S['ReporterStatus']>
  mirroring: Record<number, S['LabelMirroringStatus']>
  push: S['PushSettings']
  devices: S['DeviceStatus'][]
  /** Notices waiting for a desktop device, by its id: what POST /api/account/notifications/desktop hands out. */
  desktopNotices: Record<string, S['DesktopNotificationNotice'][]>
  davAccounts: S['AccountView'][]
  groups: S['AccountView'][]
  groupware: S['DavGroupwarePreferences']
  /** Each DAV service's or Nextcloud account's saved login (the API never returns the password). */
  davLogins: Record<number, { username: string; password: string }>
  /** IMAP/SMTP passwords saved per mail account. */
  imapPasswords: Record<number, string>
  smtpPasswords: Record<number, string>
  appearance: S['Appearance']
  reading: S['MailReadingSettings']
  totpPending: string | null
  /** The user's data export (fixtures/settings/account.ts): each read of one being built moves it on. */
  dataExport: S['DataExport'] | null
  nextId: number
}

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

/** Daily backups to a directory and a bucket: last night's succeeded, the one before failed at S3. */
function seedBackups(now: number): S['BackupStatus'] {
  const run = (id: number, startedAt: number, failure: string | null): S['BackupRun'] => ({
    id, trigger: 'scheduled', startedAt, finishedAt: startedAt + 94_000, outcome: failure ? 'failed' : 'succeeded',
    archive: backupArchive(startedAt), size: 184_320_000 + id * 1_000_000, sha256: (id.toString(16) + 'f').repeat(64).slice(0, 64), failure,
  })
  const success = run(12, now - 5 * hour, null)
  const failure = run(11, now - 29 * hour, 'Could not upload the archive to S3: S3 returned HTTP 503')
  return {
    destinations: [{ kind: 'local', location: '/backups' }, { kind: 's3', location: 's3://postroom-backups/nightly at s3.postroom.example' }],
    encrypted: true, recipients: ['age1fixture7backup0recipient0synthetic0key0for0tests0only0qqqq'],
    intervalHours: 24, keep: 7, running: false, queued: false,
    lastSuccess: success, lastFailure: failure, nextRunAt: success.startedAt + day, overdue: false,
    recent: [success, failure],
  }
}

export function seedSettings(now: number): SettingsFixture {
  const ago = (ms: number) => now - ms
  const sec = (ms: number) => Math.floor(ms / 1000)
  const reporter = (checkedAt: number, messages: number): S['ReporterStatus'] => ({
    activeId: 'dmarc-reports.example', checkedAt, includeHistory: false, pinnedId: null, pinExpiresAt: null, reason: null,
    source: 'inbox-arrivals', history: null,
    evidence: { id: 'dmarc-reports.example', domains: 3, messages, supportingDomains: 3, supportingMessages: messages },
  })
  const dav = (
    id: number, type: 'caldav' | 'carddav' | 'nextcloud', label: string, url: string, username: string,
    parentId: number | null, syncIntervalSeconds: number, lastSyncedMs: number, children: S['AccountView'][] = [],
  ): S['AccountView'] => ({
    id, type, label, email: null, parentId, provider: null, generation: 1, keywordMirroring: false,
    idleState: null, imap: null, smtp: null, folders: null,
    url, username, syncIntervalSeconds, lastAttemptAt: sec(lastSyncedMs), lastSyncedAt: sec(lastSyncedMs), lastError: null,
    children,
  })
  return {
    profile: {
      id: '1', name: 'Alex Morgan', email: 'alex@postroom.example', role: 'admin', mailConnected: true,
      createdAt: ago(412 * day), passwordChangedAt: ago(96 * day),
      totp: { enabled: true, enabledAt: ago(300 * day), recoveryCodesLeft: 8 },
      passkeys: [
        { id: 'pk-1', name: 'Studio laptop', createdAt: ago(200 * day), lastUsedAt: ago(2 * day), synced: true },
        { id: 'pk-2', name: 'Security key', createdAt: ago(150 * day), lastUsedAt: null, synced: false },
      ],
      // GET /api/account works it out from the second factors (fixtures/settings/account.ts).
      passwordMinLength: 8,
    },
    password: 'correct horse battery staple',
    sessions: [
      { id: 'session-1', current: true, userAgent: 'Postroom Native Shell (macOS)', createdAt: ago(3 * day), lastSeenAt: ago(2 * minute), expiresAt: now + 27 * day },
      { id: 'session-2', current: false, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Safari/605.1.15', createdAt: ago(9 * day), lastSeenAt: ago(5 * hour), expiresAt: now + 21 * day },
      { id: 'session-3', current: false, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0', createdAt: ago(20 * day), lastSeenAt: ago(6 * day), expiresAt: now + 10 * day },
    ],
    users: [
      { id: '1', name: 'Alex Morgan', email: 'alex@postroom.example', role: 'admin', created_at: ago(412 * day), disabled_at: null, has_totp: true, passkey_count: 2, session_count: 3, mail_connected: true },
      { id: '2', name: 'Robin Hale', email: 'robin@postroom.example', role: 'user', created_at: ago(180 * day), disabled_at: null, has_totp: false, passkey_count: 1, session_count: 1, mail_connected: true },
      { id: '3', name: 'Sam Ortega', email: 'sam@postroom.example', role: 'user', created_at: ago(40 * day), disabled_at: ago(4 * day), has_totp: false, passkey_count: 0, session_count: 0, mail_connected: false },
    ],
    invites: [
      { id: 'invite-1', email: 'jordan@postroom.example', note: 'Studio intern', role: 'user', created_at: ago(2 * day), expires_at: now + 5 * day, used_at: null, used_by_email: null },
    ],
    admin: { signup: 'invite' },
    backups: seedBackups(now),
    audit: [
      { id: 8, action: 'user.disable', actor_email: 'alex@postroom.example', target_email: 'sam@postroom.example', detail: '', created_at: ago(4 * day) },
      { id: 7, action: 'invite.create', actor_email: 'alex@postroom.example', target_email: 'jordan@postroom.example', detail: 'Member, 7 days', created_at: ago(2 * day) },
      { id: 6, action: 'oauth.revoke', actor_email: 'robin@postroom.example', target_email: 'robin@postroom.example', detail: 'Desk assistant', created_at: ago(9 * day) },
      { id: 5, action: 'account.email', actor_email: 'robin@postroom.example', target_email: 'robin@postroom.example', detail: '', created_at: ago(12 * day) },
      { id: 4, action: 'user.reset-link', actor_email: 'alex@postroom.example', target_email: 'robin@postroom.example', detail: 'Valid 24 hours', created_at: ago(30 * day) },
      { id: 3, action: 'user.role', actor_email: 'alex@postroom.example', target_email: 'robin@postroom.example', detail: 'Member', created_at: ago(60 * day) },
      { id: 2, action: 'signup.change', actor_email: 'alex@postroom.example', target_email: '', detail: 'Invite only', created_at: ago(90 * day) },
      { id: 1, action: 'token.revoke', actor_email: 'alex@postroom.example', target_email: 'alex@postroom.example', detail: '', created_at: ago(300 * day) },
    ],
    classifier: {
      enabled: false, autoApply: false, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: '', maxCharacters: 4000,
      threshold: 0.75, senderMemory: true, senderMemoryMin: 3, engine: 'chat',
    },
    highlights: { enabled: false, chatModel: null, mode: 'candidate_metadata' },
    connection: { configured: false, baseUrl: '', host: '', hasKey: false, keyHint: '', origins: ['https://router.requesty.example', 'https://openrouter.example'] },
    embeddings: {
      enabled: false, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'nomic-embed-text', dimensions: 768,
      batchSize: 16, concurrency: 1, passagePrefix: 'search_document: ', queryPrefix: 'search_query: ',
    },
    senders: [
      { address: 'news@folio.example', createdAt: ago(20 * day) },
      { address: 'tickets@northline.example', createdAt: ago(6 * day) },
    ],
    compose: { defaultAccount: 1, sendDelay: 10, signature: 'Alex Morgan\nField Notes Studio' },
    openpgp: {
      1: [{ fingerprint: '3F2A9C0D5E7B41A6C8D90E1F2A3B4C5D6E7F8091', emails: ['june@fieldnotes.example'] }],
      2: [],
    },
    reporter: { 1: reporter(ago(3 * hour), 14), 2: reporter(ago(1 * day), 6) },
    mirroring: {
      1: { mailAccountId: 1, enabled: true, pending: 0, failed: 0, uncertain: 0, latestProblem: null },
      2: { mailAccountId: 2, enabled: false, pending: 0, failed: 0, uncertain: 0, latestProblem: null },
    },
    push: { enabled: true, alwaysNotify: false, preview: true, fcmAvailable: false, publicKey: 'BFixturePublicKeyForSyntheticPush0000', transport: null, error: null, lastDeliveredAt: ago(40 * minute) },
    devices: [
      { id: 'device-1', name: 'Firefox on Linux', kind: 'browser', route: 'web', routeLabel: 'Web Push', current: false, preview: true, alwaysNotify: false, createdAt: ago(60 * day), lastUsedAt: ago(40 * minute), error: null },
      { id: 'device-2', name: 'Pixel phone', kind: 'android', route: 'unifiedpush', routeLabel: 'UnifiedPush', current: false, preview: false, alwaysNotify: true, createdAt: ago(25 * day), lastUsedAt: ago(1 * day), error: null },
    ],
    desktopNotices: {},
    davAccounts: [
      dav(10, 'nextcloud', 'Home cloud', 'https://cloud.fieldnotes.example', 'alex', null, 900, ago(5 * minute), [
        dav(11, 'caldav', 'Home cloud', 'https://cloud.fieldnotes.example/remote.php/dav', 'alex', 10, 900, ago(5 * minute)),
        dav(12, 'carddav', 'Home cloud', 'https://cloud.fieldnotes.example/remote.php/dav', 'alex', 10, 900, ago(5 * minute)),
      ]),
      dav(13, 'caldav', 'Office calendars', 'https://calendar.atlas.example/dav', 'alex.morgan', null, 1800, ago(22 * minute)),
    ],
    groups: [],
    groupware: { defaultCalendar: 1, defaultAddressBook: 4, eventMaps: true, syncIntervalMinutes: 15, timeZone: null, defaultAlerts: [], defaultAllDayAlerts: [] },
    davLogins: {
      10: { username: 'alex', password: 'fixture-app-password' },
      11: { username: 'alex', password: 'fixture-app-password' },
      12: { username: 'alex', password: 'fixture-app-password' },
      13: { username: 'alex.morgan', password: 'fixture-office-password' },
    },
    imapPasswords: { 1: 'fixture-imap-password', 2: 'fixture-imap-password' },
    smtpPasswords: { 1: 'fixture-smtp-password', 2: 'fixture-smtp-password' },
    appearance: { ...appearanceDefaults },
    reading: { markReadDelay: 3 },
    totpPending: null,
    dataExport: null,
    nextId: 100,
  }
}

/** The contract's appearance defaults (PUT fills omitted fields with these). */
export const appearanceDefaults: S['Appearance'] = {
  schemeDark: 'postroom-dark', schemeLight: 'postroom-light', accent: 'scheme', accentCustom: null, scale: 'default',
  readingSize: 15, readingFont: 'interface', density: 'comfortable', corners: 'rounded', font: 'public-sans',
  depth: 'elevated', glow: 60, motion: 'full',
}

export function settingsRoutes(store: FixtureStore): Routes {
  const context = settingsContext(store)
  const routes: Routes = {
    ...accountRoutes(store, context),
    ...adminRoutes(store, context),
    ...aiRoutes(store, context),
    ...mailSettingsRoutes(store, context),
    ...appearanceRoutes(store, context),
    ...notificationsRoutes(store, context),
    ...tagsRoutes(store, context),
    ...davRoutes(store, context),
  }
  // Preset setup saves through the manual mail and DAV routes.
  return { ...routes, ...presetRoutes(store, context, routes) }
}
