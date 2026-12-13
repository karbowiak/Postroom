// System: Scope 'user' (under Profile) shows your own index and groupware figures from /api/status,
// /api/system and /api/configuration/ai/tagging; scope 'admin' uses /api/admin/system and /api/admin/overview.
import { effect, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { dateTime, duration, fileSize, formatCount, plural, relativeTime } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Button } from '../../../ui/controls'
import { StatTile } from '../../../ui/layout'
import { isPhone } from '../../../ui/theme'
import { si } from '../icons'
import { Facts, LoadError, Note, SettingsGroup, useSettingsAction } from '../kit'

const number = (value?: number | null) => value == null ? '—' : formatCount(value)

const storageLook: Record<Schemas['StorageKind'], { label: string; tone: string }> = {
  mail: { label: 'Mail', tone: 'c-blue' }, attachments: { label: 'Attachments', tone: 'c-purple' },
  search: { label: 'Search index', tone: 'c-yellow' }, embeddings: { label: 'Semantic vectors', tone: 'c-cyan' },
  groupware: { label: 'Calendars & contacts', tone: 'c-green' }, other: { label: 'Other', tone: 'muted-foreground' },
}

/** What the account's database holds, as one bar split by kind and a legend. */
function StorageBreakdown(props: { storage?: Schemas['Storage'] }) {
  const parts = () => (props.storage?.parts ?? []).filter(part => part.bytes > 0)
  return <SettingsGroup title="Storage" padded testID="storage">
    <View role="progressbar" accessibilityLabel="Storage by kind" class="flex-row gap-0.5 h-3 rounded-full overflow-hidden bg-muted">
      {parts().map(part => <View class={'h-full bg-' + storageLook[part.kind].tone} style={{ flexGrow: part.bytes, flexBasis: 0 }} />)}
    </View>
    {parts().length ? <View class="flex-row flex-wrap gap-x-4 gap-y-1.5">
      {parts().map(part => <View testID={'storage-' + part.kind} class="flex-row items-center gap-1.5">
        <View class={'w-2.5 h-2.5 rounded-full bg-' + storageLook[part.kind].tone} />
        <Text class="text-small text-foreground">{storageLook[part.kind].label}</Text>
        <Text class="text-small text-muted-foreground tabular-nums">{fileSize(part.bytes)}</Text>
      </View>)}
    </View> : null}
    <Note>{props.storage && parts().length ? 'Your account’s database on disk. Original messages are kept for viewing their source and attachments.' : 'Measuring your account…'}</Note>
  </SettingsGroup>
}

function Tiles(props: { children?: any }) {
  return <View class="flex-row flex-wrap gap-3">{props.children}</View>
}

function UserFigures() {
  const { status, api, queries, activity, shared } = useWorkspace()
  const classifier = queries.query(() => ['configuration', 'ai', 'tagging'], () => api.get('/api/configuration/ai/tagging'))
  const sys = queries.query(() => ['system'], () => api.get('/api/system'))
  // The server measures the storage breakdown in the background: ask again until it has it.
  effect(() => {
    if (!sys.data()?.storage.measuring) return
    const again = setTimeout(() => void sys.refetch(), 3000)
    return () => clearTimeout(again)
  })
  const tags = shared.tags()
  const usage = activity.usage
  const s = () => status.data()
  const done = () => s()?.embeddings.queue.done ?? 0
  const total = () => {
    const q = s()?.embeddings.queue
    return q ? q.done + q.queued + q.running + q.retry + q.failed : 0
  }
  const semantic = () => total() ? Math.min(100, Math.round((done() / total()) * 1000) / 10) : 0
  return <>
    {status.error() && !s() ? <LoadError title="System information could not be loaded." error={status.error()} retry={() => void status.refetch()} /> : null}
    {!s() && !status.error() ? <Note>Loading system information…</Note> : null}
    {s() ? <>
      <Tiles>
        <StatTile icon={si.mail} label="Mail index" value={number(s()!.mail.indexedMessages)} tone="c-green" detail="messages indexed" />
        <StatTile icon={si.folders} label="Folders" value={number(s()!.mail.folders)} tone="c-yellow" detail="synced from your mail" />
        <StatTile icon={si['brain-circuit']} label="Semantic index" value={`${semantic()}%`} tone="c-blue"
          detail={`${number(done())} of ${number(total())} chunks`} progress={semantic() / 100} />
        <StatTile icon={si.database} label="Storage" value={sys.data() ? fileSize(sys.data()!.storage.total) : '—'} tone="c-purple" detail="Your account" />
      </Tiles>
      <StorageBreakdown storage={sys.data()?.storage} />
      <View class={isPhone() ? 'gap-4' : 'flex-row flex-wrap gap-4 items-start'}>
        <View class="flex-1 min-w-[300px]">
          <SettingsGroup title="Index & AI">
            <Facts items={[
              { label: 'Database', value: sys.data() ? `${sys.data()!.database} ${sys.data()!.databaseVersion} · Full-text search` : 'SQLite · Full-text search' },
              { label: 'Vector search', value: 'SQLite vector index' },
              { label: 'Embeddings', value: `${s()!.embeddings.model || '—'} · ${!s()!.embeddings.provider || s()!.embeddings.provider === 'none' || s()!.embeddings.provider === 'Ollama' ? 'local Ollama' : s()!.embeddings.provider} · ${s()!.embeddings.dimensions || '—'} dimensions` },
              { label: 'Tagging', value: `${classifier.data()?.enabled ? classifier.data()!.model : 'Off'} · ${plural(tags.data()?.length ?? 0, 'tag')}` },
              { label: 'AI requests', value: usage.data() ? `${plural(usage.data()!.month.requests, 'request')} in the last 30 days` : '— in the last 30 days' },
            ]} />
            {s()!.embeddings.error ? <View class="pb-3"><Alert tone="error" title={s()!.embeddings.error!} /></View> : null}
          </SettingsGroup>
        </View>
        <View class="flex-1 min-w-[300px]">
          <SettingsGroup title="Calendars & contacts">
            <Facts items={[
              { label: 'Calendars', value: number(s()!.groupware.calendars) },
              { label: 'Address books', value: number(s()!.groupware.addressBooks) },
              { label: 'Events & contacts', value: number(s()!.groupware.objects) },
            ]} />
          </SettingsGroup>
        </View>
      </View>
    </> : null}
  </>
}

/** Where backups go, whether they are encrypted, how the last ones went and when the next runs,
 * with Back up now (GET and POST /api/admin/backups). */
function Backups() {
  const { api, queries, toasts, now } = useWorkspace()
  const backups = queries.query(() => ['settings', 'admin', 'backups'], () => api.get('/api/admin/backups'), { staleTime: 0 })
  const refresh = () => Promise.all([backups.refetch(), queries.invalidate(['settings', 'admin', 'audit'])])
  const { busy, error, act } = useSettingsAction(refresh)
  // A backup that runs or waits finishes on its own: look again until it has.
  effect(() => {
    const b = backups.data()
    if (!b?.running && !b?.queued) return
    const again = setTimeout(() => void backups.refetch(), 3000)
    return () => clearTimeout(again)
  })
  const b = () => backups.data()
  const configured = () => (b()?.destinations.length ?? 0) > 0
  const destination = (d: Schemas['BackupDestination']) => (d.kind === 's3' ? 'S3 ' : 'Directory ') + d.location
  const run = (r: Schemas['BackupRun'] | null | undefined, none: string) => r
    ? [relativeTime(r.startedAt, now()), r.size != null ? fileSize(r.size) : null, r.failure ?? r.archive].filter(Boolean).join(' · ')
    : none
  // A failure newer than the last success, or a schedule more than an hour late, is an error.
  const failing = () => {
    const last = b()?.lastFailure
    return last && (!b()?.lastSuccess || last.id > b()!.lastSuccess!.id) ? last : null
  }
  const next = () => {
    if (b()?.running) return 'Running now'
    if (b()?.queued) return 'Waiting in the queue'
    const at = b()?.nextRunAt
    return at == null ? '—' : at <= now() ? 'Due now' : `${dateTime(at)} · ${relativeTime(at, now())}`
  }
  const backUp = () => act('backup', async () => {
    await api.post('/api/admin/backups')
    toasts.notify({ title: 'Backup started' })
  }, 'Could not start a backup.')
  return <SettingsGroup title="Backups" testID="system-backups"
    actions={configured() ? <Button testID="backup-now" label="Back up now" icon={si['cloud-upload']} size="sm" variant="soft"
      loading={busy() === 'backup' || !!b()?.running} disabled={!!b()?.queued} press={() => void backUp()} /> : null}
    lead={<>
      {backups.error() && !b() ? <LoadError title="The backup state could not be loaded." error={backups.error()} retry={() => void backups.refetch()} /> : null}
      {error() ? <Alert testID="backup-error" tone="error" title={error()} /> : null}
      {failing() ? <Alert testID="backup-failed" tone="error" icon={si['triangle-alert']} title="The last backup failed"
        description={`${dateTime(failing()!.startedAt)} · ${failing()!.failure ?? 'The backup stopped before it finished.'}`} /> : null}
      {b()?.overdue ? <Alert testID="backup-overdue" tone="error" icon={si['triangle-alert']} title="The scheduled backup is late"
        description="Check that the scheduler and the queue worker run: serve --all, or cron:run and queue:work." /> : null}
    </>}>
    {b() && !configured() ? <View class="py-3"><Note>Backups are off. Set POSTROOM_BACKUP_DIR or POSTROOM_BACKUP_S3_URL on the server to back it up on a schedule.</Note></View> : null}
    {b() && configured() ? <Facts items={[
      { label: 'Destinations', value: b()!.destinations.map(destination).join('\n') },
      { label: 'Encryption', value: b()!.encrypted ? `age · ${plural(b()!.recipients.length, 'recipient')}` : 'Off · whoever gets an archive can read it' },
      { label: 'Schedule', value: `Every ${plural(b()!.intervalHours, 'hour')} · keeps ${b()!.keep}` },
      { label: 'Last backup', value: run(b()!.lastSuccess, 'None yet') },
      { label: 'Last failure', value: run(b()!.lastFailure, 'None') },
      { label: 'Next backup', value: next() },
    ]} /> : null}
  </SettingsGroup>
}

function AdminFigures() {
  const { api, queries, status, now } = useWorkspace()
  const sys = queries.query(() => ['system'], () => api.get('/api/system'))
  const usage = queries.query(() => ['settings', 'admin', 'system'], () => api.get('/api/admin/system'), { staleTime: 0 })
  const overview = queries.query(() => ['settings', 'admin', 'overview'], () => api.get('/api/admin/overview'), { staleTime: 0 })
  const u = () => usage.data()
  return <>
    {usage.error() ? <LoadError title="System information could not be loaded." error={usage.error()} retry={() => void usage.refetch()} /> : null}
    {!u() && !usage.error() ? <Note>Loading system information…</Note> : null}
    {u() ? <>
      <Tiles>
        <StatTile icon={si.users} label="Users" value={number(u()!.totals.users)} tone="c-green" detail={`${number(u()!.totals.accounts)} connected accounts`} />
        <StatTile icon={si.mail} label="Mail" value={number(u()!.totals.messages)} tone="c-blue" detail="messages across all users" />
        <StatTile icon={si.database} label="Database" value={fileSize(u()!.database)} tone="c-purple" detail="SQLite on disk" />
        <StatTile icon={si.activity} label="Uptime" value={duration(u()!.startedAt, now())} tone="c-yellow" detail={`Postroom ${status.data()?.version ?? ''}`} />
      </Tiles>
      <SettingsGroup title="Usage by user" testID="system-usage">
        {isPhone() ? null : <View class="flex-row py-2 border-b border-border">
          {['User', 'Accounts', 'Messages', 'Events & contacts', 'Storage'].map((label, i) =>
            <Text class={'text-meta font-medium text-muted-foreground ' + (i ? 'w-[110px] text-right' : 'flex-1')}>{label}</Text>)}
        </View>}
        {u()!.users.map((user, index) => <View class={(index ? 'border-t border-border ' : '') + (user.disabled ? 'opacity-60 ' : '') + (isPhone() ? 'py-2.5 gap-0.5' : 'flex-row items-center py-2')}>
          <View class={isPhone() ? '' : 'flex-1 min-w-0'}>
            <Text class="text-small font-semibold text-foreground-strong truncate">{user.name || user.email}</Text>
            {user.name ? <Text class="text-meta text-muted-foreground truncate">{user.email}</Text> : null}
          </View>
          {[
            ['Accounts', number(user.mailAccounts + user.groupwareAccounts)], ['Messages', number(user.messages)],
            ['Events & contacts', number(user.items)], ['Storage', fileSize(user.storage)],
          ].map(([label, value]) => isPhone()
            ? <View class="flex-row justify-between"><Text class="text-small text-muted-foreground">{label}</Text><Text class="text-small text-foreground-strong tabular-nums">{value}</Text></View>
            : <Text class="w-[110px] text-right text-small text-foreground tabular-nums">{value}</Text>)}
        </View>)}
        <View class="py-3"><Note>Storage is estimated per user; the database also holds shared indexes.</Note></View>
      </SettingsGroup>
      <SettingsGroup title="Background work">
        <Facts items={[
          { label: 'Completed · 24 h', value: number(overview.data()?.queue.done) },
          { label: 'Running', value: number(overview.data()?.queue.running) },
          { label: 'Waiting', value: number(overview.data()?.queue.queued) },
          { label: 'Failed', value: number(overview.data()?.queue.failed) },
        ]} />
      </SettingsGroup>
      <Backups />
      <SettingsGroup title="Server">
        <Facts items={[
          { label: 'Version', value: status.data()?.version ?? '—' },
          { label: 'Running since', value: dateTime(u()!.startedAt) },
          { label: 'Server time', value: status.data()?.serverTime ? dateTime(Date.parse(status.data()!.serverTime)) : '—' },
          { label: 'Platform', value: sys.data() ? `${sys.data()!.runtime} · ${sys.data()!.platform} · ${sys.data()!.architecture}` : '—' },
          { label: 'Database', value: sys.data() ? `${sys.data()!.database} ${sys.data()!.databaseVersion}` : '—' },
        ]} />
      </SettingsGroup>
    </> : null}
  </>
}

/** The figures, for Profile (`user`) and Administration → System (`admin`). */
export function SystemFigures(props: { scope: 'user' | 'admin' }) {
  return <View class="gap-4">{props.scope === 'admin' ? <AdminFigures /> : <UserFigures />}</View>
}

export function SystemSection() {
  return <View testID="settings-section-system" class="gap-4"><SystemFigures scope="admin" /></View>
}
