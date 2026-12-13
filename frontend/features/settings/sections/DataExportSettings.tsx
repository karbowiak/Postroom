// Export your data: one ZIP archive of the user's mail (mbox), calendars (.ics) and contacts (.vcf),
// built on the server (GET/POST /api/account/export). Starting one needs a recent proof of identity,
// so "Confirm it's you" can open first (state/verification.ts). While it is built, the export's
// progress refreshes every 1.5 s, and /live `activity` events refresh it too (platform/live.ts).
//
// Download works as an attachment's does (features/mail/AttachmentChip.tsx): the web opens the
// download route in the browser, whose session cookie authenticates it, so no token goes in the
// address. A native host fetches it with the session and saves it to ~/Downloads, which nsh's
// `writeFile` limits to 8 MiB; a larger archive downloads from Postroom in a browser.
import { cleanup, computed, effect, openUrl, signal, UrlScheme, View } from 'nsh'
import { Files } from 'postroom-native'
import { errorMessage } from '../../../api/errors'
import type { Schemas } from '../../../api/client'
import { dateTime, fileSize, formatCount, relativeTime } from '../../../data/format'
import { useWorkspace } from '../../../state/workspace'
import { Meter } from '../../../ui/dashboard'
import { Alert, Button } from '../../../ui/controls'
import { ConfirmModal } from '../../../ui/Modal'
import { LoadError, Note, SettingsGroup, SettingsRow, useSettingsAction } from '../kit'

type DataExport = Schemas['DataExport']

/** The largest file a native host saves: nsh's `writeFile` takes at most 8 MiB. */
export const nativeSaveLimit = 8 * 1024 * 1024

const phases: Record<Schemas['ExportPhase'], string> = {
  mail: 'Reading mail',
  calendars: 'Reading calendars',
  contacts: 'Reading contacts',
  finishing: 'Finishing the archive',
}

/**
 * How Download gets export `target`: a native host saves it with the session (`save`), unless it is
 * larger than the host can save (`too-large`); the web opens the route at the server's origin, whose
 * session cookie authenticates it (`open`). The address never carries a token.
 */
export function downloadPlan(target: Pick<DataExport, 'id' | 'size'>, host: { native: boolean; origin?: string | null }) {
  const path = `/api/account/export/${target.id}/download`
  if (host.native) return (target.size ?? 0) > nativeSaveLimit ? { kind: 'too-large' as const } : { kind: 'save' as const, path }
  return host.origin ? { kind: 'open' as const, url: host.origin + path } : { kind: 'unavailable' as const }
}

export function useDataExport() {
  const { api, queries } = useWorkspace()
  return queries.query(() => ['settings', 'export'], () => api.get('/api/account/export'), { staleTime: 0 })
}

export function DataExportSettings() {
  const { api, toasts, fetchBytes, now } = useWorkspace()
  const exported = useDataExport()
  const { busy, error, act } = useSettingsAction(() => exported.refetch())
  const confirm = signal<'' | 'cancel' | 'delete'>('')
  const current = () => exported.data() ?? null
  const building = computed(() => current()?.state === 'building')
  effect(() => {
    if (!building()) return
    const timer = setInterval(() => void exported.refetch(), 1500)
    cleanup(() => clearInterval(timer))
  })

  const start = () => act('start', () => api.post('/api/account/export'), 'Could not start the export.')
  const remove = () => act('remove', async () => {
    const target = current()
    confirm.set('')
    if (target) await api.delete('/api/account/export/{id}', { params: { id: target.id } })
  }, 'Could not delete the export.')

  const failed = (title: string) => (cause: unknown) => toasts.notify({ title, description: errorMessage(cause), tone: 'error' })
  async function download(target: DataExport) {
    // The web app is served from the server's own origin: the route opens there.
    const plan = downloadPlan(target, { native: !!fetchBytes, origin: UrlScheme.url()?.match(/^https?:\/\/[^/]+/)?.[0] })
    if (plan.kind === 'too-large') {
      toasts.notify({
        title: 'Download it in a browser',
        description: `This app saves files up to 8 MB, and the export is ${fileSize(target.size)}. Open Postroom in a browser to download it.`,
        tone: 'neutral',
      })
    } else if (plan.kind === 'save') {
      try {
        const file = await fetchBytes!(plan.path)
        const { saveToDownloads } = await import('../../../platform/downloads')
        const saved = await saveToDownloads(target.fileName, file.bytes)
        toasts.notify({
          title: 'Saved to Downloads', description: saved.split('/').pop(), tone: 'success',
          action: { label: 'Open', run: () => void Files.open(saved).catch(failed('Could not open the file')) },
        })
      } catch (cause) {
        failed('Could not download the export')(cause)
      }
    } else if (plan.kind === 'open') {
      void openUrl(plan.url).catch(() => toasts.notify({ title: 'Could not download the export', tone: 'error' }))
    } else {
      toasts.notify({ title: 'Downloads open in the browser', description: 'This app cannot save the export.', tone: 'neutral' })
    }
  }

  const progress = (target: DataExport) => {
    const p = target.progress
    if (!p) return { value: 0, text: 'Starting…' }
    const value = p.total ? (p.done / p.total) * 100 : 0
    return { value, text: p.total ? `${phases[p.phase]} · ${formatCount(p.done)} of ${formatCount(p.total)} items` : phases[p.phase] }
  }

  return <View testID="data-export" class="gap-4">
    {exported.error() && !current()
      ? <LoadError title="Your data export could not be loaded" error={exported.error()} retry={() => void exported.refetch()} />
      : null}
    {error() ? <Alert tone="error" title={error()} /> : null}
    <SettingsGroup title="Export your data" testID="data-export-group"
      description="Download your mail, calendars and contacts in standard formats that other programs open: mail as mbox, calendars as iCalendar (.ics) and contacts as vCard (.vcf).">
      {(() => {
        const target = current()
        if (exported.loading() && !target) return <SettingsRow title="Data export" description="Loading…" />
        if (!target) return <SettingsRow title="Data export" description="Postroom builds one ZIP archive on the server. You confirm it's you first. Messages whose body Postroom has not downloaded are left out, and the archive's README lists them.">
          <Button testID="export-start" label="Export your data" loading={busy() === 'start'} press={start} />
        </SettingsRow>
        if (target.state === 'building') {
          const shown = progress(target)
          return <SettingsRow testID="export-building" title="Building your export" description={shown.text}
            extra={<Meter value={shown.value} tone="primary" label="Export progress" />}>
            <Button testID="export-cancel" label="Cancel" variant="soft" tone="neutral" press={() => confirm.set('cancel')} />
          </SettingsRow>
        }
        if (target.state === 'ready') return <SettingsRow testID="export-ready" title="Your export is ready"
          description={`${fileSize(target.size)} · Expires ${dateTime(target.expiresAt)}${target.downloadedAt ? ` · Downloaded ${relativeTime(target.downloadedAt, now())}` : ''}`}>
          <View class="flex-row gap-2">
            <Button testID="export-download" label="Download" press={() => void download(target)} />
            <Button testID="export-delete" label="Delete" variant="soft" tone="error" press={() => confirm.set('delete')} />
          </View>
        </SettingsRow>
        return <SettingsRow testID={`export-${target.state}`}
          title={target.state === 'failed' ? 'The export failed' : 'Your export expired'}
          description={target.state === 'failed'
            ? target.error || 'The export could not be built.'
            : `It expired on ${dateTime(target.expiresAt)}, and the server deleted it.`}>
          <View class="flex-row gap-2">
            <Button testID="export-start" label="Export again" loading={busy() === 'start'} press={start} />
            <Button testID="export-delete" label="Delete" variant="soft" tone="neutral" loading={busy() === 'remove'} press={() => void remove()} />
          </View>
        </SettingsRow>
      })()}
    </SettingsGroup>
    <Note class="px-1">The download is not encrypted: keep it safe. The server keeps the export for 7 days, encrypted, and then deletes it. It holds no passwords, tokens or settings.</Note>
    <ConfirmModal open={confirm() !== ''} close={() => confirm.set('')} confirm={() => void remove()} busy={busy() === 'remove'}
      testID="export-confirm" confirmTestID="export-confirm-submit"
      title={confirm() === 'cancel' ? 'Cancel the export?' : 'Delete the export?'}
      description={confirm() === 'cancel'
        ? 'Postroom stops building it and deletes what it wrote.'
        : 'Postroom deletes the archive from the server. You can export your data again.'}
      label={confirm() === 'cancel' ? 'Cancel export' : 'Delete'} />
  </View>
}
