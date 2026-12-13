import { View } from 'nsh'
import { Text } from '../../../ui/text'
import { countLabel, inboxDayDate, triageLabel, triageOutcome } from '../../../data/mailCards'
import { useWorkspace } from '../../../state/workspace'
import { Button } from '../../../ui/controls'
import { Modal } from '../../../ui/Modal'
import { Icon } from '../../../ui/primitives'
import { tokenColor } from '../../../ui/theme'
import archive from '../../../assets/icons/archive.svg'
import flag from '../../../assets/icons/flag.svg'
import folderX from '../../../assets/icons/folder-x.svg'
import info from '../../../assets/icons/info.svg'
import loader from '../../../assets/icons/loader-circle.svg'
import play from '../../../assets/icons/play.svg'
import { formatCount } from '../../../data/format'
import { lookClass } from '../../../ui/look'

function Fact(props: { icon: any; text: string; muted?: boolean }) {
  return <View class="flex-row items-start gap-2">
    <View class="pt-0.5"><Icon src={props.icon} size={15} /></View>
    <Text class={'flex-1 text-body ' + (props.muted ? 'text-muted-foreground' : 'text-foreground-strong')}>{props.text}</Text>
  </View>
}

/** The review step of Mark all done, the reference's InboxTriageDialog: exact counts, then progress and results. */
export function TriageDialog() {
  const { mail, cards } = useWorkspace()
  const t = cards.triage
  const status = () => t.status()
  const phase = () => t.phase()
  const title = () => status() && t.target() ? triageLabel(status()!.eligible, t.target()!) : 'Mark all done'
  const description = () => {
    const target = t.target()
    return target ? `From ${inboxDayDate(target.day)}${target.bundle ? `, ${target.bundle} bundle` : ''}` : undefined
  }
  const handled = () => { const s = status(); return s ? s.archived + s.skipped + s.failed + s.uncertain : 0 }
  const accountName = (id: number) => mail.accounts.data()?.find(a => a.id === id)?.label || 'one mail account'
  const canContinue = () => phase() === 'error' && !!status()?.confirmed && status()!.nextBatch != null
  const running = () => phase() === 'running'
  return <Modal open={t.open()} close={() => { if (!running()) t.close() }} title={title()} description={description()} testID="triage-dialog"
    footer={<>
      {phase() === 'review' ? <Button testID="triage-confirm" icon={archive} disabled={!status()?.eligible} press={() => void t.confirm()}
        label={status()?.eligible ? `Archive ${formatCount(status()!.eligible)}` : 'Nothing to archive'} /> : null}
      {canContinue() ? <Button icon={play} label={`Continue with ${formatCount(status()!.remaining)}`} press={() => void t.resume()} /> : null}
      {running() ? <Button label="Archiving" loading /> : <Button variant="ghost" tone="neutral" testID="triage-close"
        label={phase() === 'review' || phase() === 'loading' ? 'Cancel' : 'Close'} press={() => t.close()} />}
    </>}>
    {phase() === 'loading' ? <View class="flex-row items-center gap-2">
      <Icon src={loader} size={15} /><Text class="text-body text-foreground-strong">Counting the messages on this day…</Text>
    </View> : null}
    {status() ? <View class="gap-2">
      <Fact icon={archive} text={`${countLabel(status()!.eligible, 'message')} ${phase() === 'review' ? 'will move to Archive' : 'reviewed for Archive'}`} />
      {status()!.pinned ? <Fact icon={flag} text={`${countLabel(status()!.pinned, 'flagged message')} ${status()!.pinned === 1 ? 'stays' : 'stay'} in the Inbox`} /> : null}
      {status()!.accounts.filter(a => a.unavailable > 0).map(a => <Fact icon={folderX}
        text={`${countLabel(a.unavailable, 'message')} in ${accountName(a.mailAccountId)} ${a.unavailable === 1 ? 'stays' : 'stay'}: no Archive folder`} />)}
      {phase() === 'review' ? <Fact icon={info} muted text="Read state and tags stay. Mail that arrives after this review stays in the Inbox." /> : null}
    </View> : null}
    {status() && (phase() === 'running' || phase() === 'done' || (phase() === 'error' && status()!.confirmed)) ? <View class="gap-2">
      <View class="h-1.5 rounded-full bg-muted overflow-hidden">
        <View class="h-full rounded-full bg-primary" style={{ width: `${Math.round(Math.min(1, handled() / Math.max(status()!.eligible, 1)) * 100)}%` }} />
      </View>
      <Text testID="triage-outcome" class="text-body text-foreground-strong">{running()
        ? `Archiving… ${formatCount(handled())} of ${formatCount(status()!.eligible)}` : triageOutcome(status()!)}</Text>
      {status()!.skipped && !running() ? <Text class="text-small text-muted-foreground">Messages that were flagged, moved or changed after the review stay where they are.</Text> : null}
      {status()!.failed && !running() ? <Text class="text-small text-muted-foreground">Messages that failed stay in the Inbox. Activity lists each attempt.</Text> : null}
      {status()!.uncertain && !running() ? <Text class="text-small text-muted-foreground">The server has not confirmed every move yet. The next sync settles the count.</Text> : null}
    </View> : null}
    {t.error() ? <View class={lookClass("flex-row gap-2 rounded-card bg-c-red/10 p-3")}>
      <Icon src={info} size={15} color={tokenColor('c-red')} /><Text class="flex-1 text-small text-c-red">{t.error()}</Text>
    </View> : null}
  </Modal>
}
