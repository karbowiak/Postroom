// Parameterized test entry over the fixture backend, configured via `host.params`.
// Replaces trivial test wrapper entries that differ only by fixture seed, initialPath or transport tweaks.
import { host, mount, Text, View } from 'nsh'
import { Window } from 'nsh/desktop'
import { createApi } from '../api/client'
import type { Api, Schemas } from '../api/client'
import { base64 } from '../api/http'
import { connect } from '../connect'
import { serverUrl } from '../features/auth/server'
import { endFixtureSession, setFixtureAuth } from '../fixtures/auth'
import { createFixtureServer } from '../fixtures/server'
import { fixtureDataExport } from '../fixtures/settings/account'
import { createFixtureStore } from '../fixtures/store'
import { AppWindow } from '../shell/AppWindow'
import { Root } from '../shell/Root'
import { Shell } from '../shell/Shell'
import type { CoreOptions } from '../state/core'
import { createWorkspace, WorkspaceContext } from '../state/workspace'
import '../ui/fonts'

interface FixtureParams {
  initialPath?: string
  cards?: boolean
  showRoute?: boolean
  aiOn?: boolean
  outbox?: boolean
  noMailbox?: boolean
  totpOff?: boolean
  /** The session's proof of identity is older than ten minutes: sensitive changes ask to confirm it is you. */
  unverified?: boolean
  /** Offer passkeys as a browser with WebAuthn does. */
  passkeys?: boolean
  noMcp?: boolean
  slowCalendar?: boolean
  quickRead?: boolean
  signIn?: 'default' | 'server' | 'two-step' | 'setup'
  /** Attachments fetched with the session, as a native host's are: every one a synthetic PDF. */
  files?: boolean
  /** A data export in Settings → Profile (fixtures/settings/account.ts). */
  dataExport?: Schemas['ExportState'] | 'large'
}

/** A one-page synthetic PDF (PDFKit rebuilds the cross-reference table it leaves out). */
const syntheticPdf = new TextEncoder().encode(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 54 >> stream
BT /F1 36 Tf 72 720 Td (Synthetic proofs) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R >>
%%EOF`)

function RouteApp(props: CoreOptions) {
  const workspace = createWorkspace(props)
  return <Window id="main" title="Postroom" defaultSize={{ width: 1440, height: 900 }} closeOnEscape={false}>
    <WorkspaceContext.Provider value={workspace}>
      <View class="flex-1">
        <Shell />
        <Text testID="route-path" class="absolute bottom-0 right-0 text-tiny opacity-0">{workspace.path()}</Text>
      </View>
    </WorkspaceContext.Provider>
  </Window>
}

const p = host.params as FixtureParams
const store = createFixtureStore(undefined, { cards: p.noMailbox ? false : p.cards !== false })

if (p.aiOn) store.settings.classifier = { ...store.settings.classifier, enabled: true, model: 'qwen3:8b' }
if (p.totpOff) store.settings.profile.totp = { enabled: false, enabledAt: null, recoveryCodesLeft: 0 }
if (p.unverified) setFixtureAuth(store, { verified: false })
if (p.quickRead) store.settings.reading.markReadDelay = 0
if (p.dataExport) store.settings.dataExport = fixtureDataExport(store, p.dataExport)
if (p.noMailbox) {
  store.mail.accounts = []
  store.mail.folders = []
  store.mail.messages = []
}
if (p.outbox) {
  const draft = (id: string, subject: string, state: Schemas['DraftState'], extra: Partial<Schemas['Draft']> = {}): Schemas['Draft'] => ({
    id, revision: 1, state, messageId: `<${id}@postroom.example>`, mailAccountId: 1, updatedAt: store.now,
    to: ['sam@example.test'], cc: [], bcc: [], subject, text: 'Synthetic outbox draft.', attachments: [], attachmentIds: [], references: [], inReplyTo: null,
    ...extra,
  })
  store.mail.drafts.push(
    draft('outbox-queued', 'Quarterly figures', 'queued', { sendAt: Date.now() + 86_400_000 }),
    draft('outbox-uncertain', 'Venue booking', 'uncertain', { error: 'Connection closed after DATA' }),
    draft('outbox-draft', 'Still writing', 'draft'),
  )
}

if (p.signIn) {
  setFixtureAuth(store, {
    signedIn: false,
    twoStep: p.signIn === 'two-step',
    ...(p.signIn === 'default' ? { signup: true } : {}),
    ...(p.signIn === 'setup' ? { setup: true } : {}),
  })
  const options = connect({ mode: 'fixtures', store, initialPath: p.initialPath })
  if (p.signIn === 'default') {
    mount(() => <View class="flex-1">
      <Root {...options} />
      <View testID="fixture-end-session" role="button" accessibilityLabel="End the session on the server" onPress={() => endFixtureSession(store)}
        class="absolute left-2 bottom-12 w-3 h-3 opacity-0" />
    </View>)
  } else if (p.signIn === 'server') {
    // mail.provider.test stands for a mail server's own site at the address: no Postroom API there.
    const fixture = createFixtureServer({ store })
    const api = createApi(async request => serverUrl() === 'https://mail.provider.test'
      ? { status: 404, body: { type: 'about:blank', status: 404, title: 'Not Found' } }
      : fixture.transport(request))
    mount(() => <Root {...options} api={api} askServer />)
  } else {
    mount(() => <Root {...options} />)
  }
} else if (p.noMcp) {
  const server = createFixtureServer({ store })
  const missing = ['/api/mcp/access', '/api/mcp/token', '/api/mcp/grants']
  const transport: typeof server.transport = async request => missing.some(path => request.path.startsWith(path))
    ? { status: 501, body: { message: `The fixture server does not implement ${request.method.toUpperCase()} ${request.path}` } }
    : server.transport(request)
  mount(AppWindow, { api: createApi(transport), now: () => server.store.now, initialPath: p.initialPath ?? '/settings/mcp' })
} else {
  const base = connect({ mode: 'fixtures', store, latency: p.slowCalendar ? 150 : undefined, initialPath: p.initialPath })
  const options: CoreOptions = p.slowCalendar
    ? {
      ...base,
      api: {
        ...base.api,
        get: ((path: string, opts?: object) => path === '/api/calendars'
          ? new Promise(done => setTimeout(done, 900)).then(() => (base.api.get as (path: string, opts?: object) => Promise<unknown>)(path, opts))
          : (base.api.get as (path: string, opts?: object) => Promise<unknown>)(path, opts)) as Api['get'],
      },
    }
    : base
  const files: Partial<CoreOptions> = p.files ? {
    fetchBytes: async () => ({ type: 'application/pdf', bytes: syntheticPdf }),
    fetchDataUrl: async path => path.includes('/attachments/') ? `data:application/pdf;base64,${base64(syntheticPdf)}` : base.fetchDataUrl!(path),
  } : {}
  mount(p.showRoute ? RouteApp : AppWindow, { ...options, ...files, ...(p.passkeys ? { passkeys: true } : {}) })
}
