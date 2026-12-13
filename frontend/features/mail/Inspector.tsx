import { effect, Scroll, signal, untracked, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset } from 'nsh/types'
import { errorMessage } from '../../api/errors'
import listIcon from '../../assets/icons/list.svg'
import shield from '../../assets/icons/shield.svg'
import code from '../../assets/icons/file-code-2.svg'
import safe from '../../assets/icons/shield-check.svg'
import textIcon from '../../assets/icons/text.svg'
import clip from '../../assets/icons/paperclip.svg'
import { useWorkspace } from '../../state/workspace'
import { Alert, Badge } from '../../ui/controls'
import { Modal } from '../../ui/Modal'
import { Icon } from '../../ui/primitives'
import { tokenColor, focusRing } from '../../ui/theme'
import { fileSize } from '../../data/format'
import { lookClass } from '../../ui/look'

type Tab = 'headers' | 'authentication' | 'html' | 'sanitizedHtml' | 'text' | 'attachments'
const tabs: { value: Tab; label: string; icon: ImageAsset }[] = [
  { value: 'headers', label: 'Headers', icon: listIcon }, { value: 'authentication', label: 'Authentication', icon: shield },
  { value: 'html', label: 'Original HTML', icon: code }, { value: 'sanitizedHtml', label: 'Safe HTML', icon: safe },
  { value: 'text', label: 'Text', icon: textIcon }, { value: 'attachments', label: 'Attachments', icon: clip },
]

/** The message inspector, the reference's MailInspector: headers, authentication results and sources. */
export function InspectorModal(props: { id: number | null; close: () => void }) {
  const { api, queries } = useWorkspace()
  const tab = signal<Tab>('headers')
  effect(() => { props.id; untracked(() => tab.set('headers')) })
  const data = queries.query(() => props.id === null ? false : ['mail', 'inspect', props.id], () => api.get('/api/messages/{id}/inspect', { params: { id: props.id! } }))
  const headers = () => (data.data()?.headers ?? '').split('\n').map(line => {
    const at = line.indexOf(':')
    return { name: line.slice(0, at), value: line.slice(at + 1).trim() }
  }).filter(h => h.name)
  const source = () => {
    const d = data.data()
    if (!d) return ''
    return tab() === 'html' ? d.html || '(No HTML part)' : tab() === 'sanitizedHtml' ? d.sanitizedHtml || '(No HTML part)' : d.text
  }
  return <Modal full open={props.id !== null} close={props.close} title="Message inspector" description="Headers, authentication and the original sources." width={860} testID="inspector">
    <View role="tablist" accessibilityLabel="Message inspector sections" class="flex-row flex-wrap gap-1">
      {tabs.map(t => <View role="tab" focusable accessibilityLabel={t.label} accessibilityState={{ selected: tab() === t.value }} onPress={() => tab.set(t.value)}
        class={lookClass(focusRing + ' ' + ('flex-row items-center gap-1.5 min-h-8 px-2.5 rounded-control border ' + (tab() === t.value ? 'bg-active border-selected-ring' : 'border-transparent hover:bg-hover')))}>
        <Icon src={t.icon} size={14} color={tab() === t.value ? tokenColor('primary') : undefined} />
        <Text class={'text-small ' + (tab() === t.value ? 'font-semibold text-primary' : 'text-foreground-strong')}>{t.label}</Text>
      </View>)}
    </View>
    <View class={lookClass("h-[420px] rounded-card border border-border bg-background-muted overflow-hidden")}>
      <Scroll class="flex-1"><View class="p-4 gap-2">
        {data.loading() ? <Text class="text-small text-muted-foreground">Loading message details…</Text>
          : data.error() ? <Alert tone="error" title="Could not load message details" description={errorMessage(data.error())} />
          : <>
        {tab() === 'headers' ? headers().map(h => <View class="flex-row gap-3">
          <Text class="w-44 text-small font-semibold text-foreground-strong">{h.name}</Text>
          <View selectable class="flex-1"><Text class="text-small font-mono text-foreground">{h.value}</Text></View>
        </View>) : null}
        {tab() === 'authentication' ? <>
          <View class="flex-row items-center gap-2">
            <Text class="text-body font-medium text-foreground-strong">Sender</Text>
            <Badge label={data.data()?.senderVerdict.verified ? 'Verified' : 'Not verified'} tone={data.data()?.senderVerdict.verified ? 'success' : 'warning'} />
          </View>
          {(data.data()?.authenticationReport.results ?? []).map(r => <View class={lookClass("flex-row items-center gap-3 rounded-row bg-card border border-border px-3 py-2")}>
            <Text class="w-16 text-small font-semibold uppercase text-foreground-strong">{r.method}</Text>
            <Badge label={r.result} tone={r.result === 'pass' ? 'success' : r.result === 'fail' ? 'error' : 'neutral'} />
            <Text class="flex-1 text-small text-muted-foreground">{r.domain ?? ''}</Text>
            <Text class="text-meta text-muted-foreground">{r.aligned ? 'Aligned' : 'Not aligned'}</Text>
          </View>)}
        </> : null}
        {tab() === 'html' || tab() === 'sanitizedHtml' || tab() === 'text'
          ? <View selectable><Text testID="inspector-source" class="text-small font-mono text-foreground">{source()}</Text></View> : null}
        {tab() === 'attachments' ? (data.data()?.attachments.length ? data.data()!.attachments.map(a => <View class={lookClass("flex-row items-center gap-3 rounded-row bg-card border border-border px-3 py-2")}>
          <Icon src={clip} size={14} />
          <Text class="flex-1 text-small text-foreground-strong">{a.filename}</Text>
          <Text class="text-meta text-muted-foreground">{`${a.contentType} · ${a.disposition} · ${fileSize(a.size)}`}</Text>
        </View>) : <Text class="text-small text-muted-foreground">No attachments.</Text>) : null}
          </>}
      </View></Scroll>
    </View>
  </Modal>
}
